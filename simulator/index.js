/**
 * simulator/index.js — SENSOR NODES (perception layer)
 * ----------------------------------------------------
 * Simulates 30 GPS/BLE collar nodes and 3 shelter climate nodes.
 *
 * Each node builds a BINARY radio frame (see shared/codec.js), signs it with
 * its own secret key (HMAC "MIC") and "transmits" it by publishing the frame
 * (base64) to MQTT topic  farm/lora/up/<devEUI>  on the gateway's radio broker.
 * That MQTT broker stands in for the LoRa radio channel: the simulator never
 * talks to the cloud directly, everything has to go through the gateway.
 *
 * Collar timing:
 *   - every 5 min (simulated) normally,
 *   - every 1 min ("fast mode") when the cow is within 20 m of the fence or outside it.
 * Shelter node timing: every 60 s (simulated).
 *
 * The simulator also listens to  farm/sim/control  for demo-scenario commands
 * (make a cow escape, switch a collar off, heat up a shelter, inject faults).
 * That topic is a *simulation knob*, not part of the real system.
 */
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const { devices, settings } = require('../shared/config');
const clock = require('../shared/clock');
const codec = require('../shared/codec');
const { makeLogger } = require('../shared/log');
const { CowModel, makeRng, proj } = require('./cow-model');
const { ShelterModel } = require('./shelter-model');

const log = makeLogger('simulator');
const rng = Math.random;
const STEP_S = 10; // physics step: 10 simulated seconds
const PACKET_LOSS = Number(process.env.PACKET_LOSS ?? 0.003); // radio is not perfect
const LOW_BATTERY_MV = 3300;

// ---------------------------------------------------------------------------
// Create nodes. If the history seeder ran, continue from its final cow state
// so the live trails join the 7-day history smoothly.
// ---------------------------------------------------------------------------
let seedState = {};
const seedFile = path.join(settings.dataDir, 'seed-state.json');
if (fs.existsSync(seedFile)) {
  for (const c of JSON.parse(fs.readFileSync(seedFile, 'utf8')).cows) seedState[c.cowId] = c;
}

const collars = devices.collars.map((d, i) => {
  const s = seedState[d.cow_id] || {};
  const cow = new CowModel({
    cowId: d.cow_id, homeShelterId: d.home_shelter_id, rng, x: s.x, y: s.y, state: s.state,
    batteryMv: s.batteryMv,
    // COW-009 has an old battery: it will raise a low-battery alert early in the demo.
    drainPerMsg: d.cow_id === 'COW-009' ? 0.8 : 0.05,
  });
  if (d.cow_id === 'COW-009') cow.batteryMv = 3312;
  const start = clock.now();
  return {
    dev: d, cow,
    fcnt: 0,
    lastTx: start,
    nextTx: start + Math.floor(rng() * 300) * 1000, // stagger so they don't all talk at once
    enabled: true,
  };
});

const shelterNodes = devices.shelter_nodes.map((d) => ({
  dev: d,
  model: new ShelterModel({ id: d.shelter_id, rng: makeRng(d.shelter_id * 97) }),
  fcnt: 0,
  downFcnt: 0, // last accepted downlink counter (replay protection on the node side)
  nextTx: clock.now() + Math.floor(rng() * 60) * 1000,
  bootAt: clock.now(),
  fanOverride: false,
  sensorFault: false,
}));

// Warm up the shelter climate so the first readings are realistic.
for (const n of shelterNodes) for (let i = 0; i < 120; i++) n.model.step(60, clock.now() - (120 - i) * 60000, 3);

// ---------------------------------------------------------------------------
// MQTT "radio"
// ---------------------------------------------------------------------------
const radio = mqtt.connect(`mqtt://127.0.0.1:${settings.radioMqttPort}`, { clientId: 'simulator-radio', reconnectPeriod: 1000 });
radio.on('connect', () => {
  log.info(`connected to gateway radio broker (port ${settings.radioMqttPort}); ${collars.length} collars, ${shelterNodes.length} shelter nodes`);
  radio.subscribe(['farm/lora/down/+', 'farm/sim/control']);
});
radio.on('error', (e) => log.warn('radio error', e.message));

const recentFrames = []; // remembered for the "replay attack" fault injection
let pendingFault = null; // one-shot fault requested by the demo scenario

function transmit(devEui, frame) {
  if (rng() < PACKET_LOSS) return; // lost on air: gateway will see a gap in the frame counter
  radio.publish(`farm/lora/up/${devEui}`, frame.toString('base64'));
  recentFrames.push({ devEui, frame });
  if (recentFrames.length > 50) recentFrames.shift();
}

/** Possibly corrupt a frame to test the gateway's filtering (random or scenario-driven). */
function maybeInjectFault(kind, devEui, frame, payloadObj, rebuild) {
  let fault = null;
  const applicable = !(pendingFault?.kind === 'gps_jump' && payloadObj.shelterId); // no GPS inside a shelter
  if (pendingFault && pendingFault.kinds.includes(kind) && applicable) {
    fault = pendingFault.kind;
    pendingFault = null;
  } else if (rng() < settings.faultRate) {
    const options = kind === 'collar' ? ['bad_mic', 'replay', 'gps_jump'] : ['bad_mic', 'sensor_spike'];
    fault = options[Math.floor(rng() * options.length)];
  }
  if (!fault) return frame;
  log.info(`FAULT INJECTED on ${devEui}: ${fault}`);
  switch (fault) {
    case 'bad_mic': {
      const bad = Buffer.from(frame);
      bad[20] ^= 0xff; // flip bits in the payload -> MIC no longer matches
      return bad;
    }
    case 'replay': {
      const old = recentFrames.find((f) => f.devEui === devEui) || recentFrames[0];
      if (old) radio.publish(`farm/lora/up/${old.devEui}`, old.frame.toString('base64'));
      return frame; // the real frame is still sent afterwards
    }
    case 'gps_jump':
      if (payloadObj.shelterId) return frame; // no GPS in a shelter
      return rebuild({ ...payloadObj, lat: payloadObj.lat + 0.03 }); // ≈3.3 km jump: > 5 m/s even over a 5-min interval
    case 'sensor_spike':
      return rebuild({ ...payloadObj, tempC: 85, nh3Ppm: 250 });
    default:
      return frame;
  }
}

// ---------------------------------------------------------------------------
// Sending one collar message
// ---------------------------------------------------------------------------
function sendCollar(c, tMs) {
  const cow = c.cow;
  c.lastTx = tMs;
  const loc = cow.location();
  const outdoors = loc.shelterId === 0;
  const act = cow.collectActivity();
  cow.batteryMv -= cow.drainPerMsg * (outdoors ? 1.5 : 0.5); // GPS fix costs more energy
  let lat = 0, lon = 0, hdop = 0;
  if (outdoors) {
    // GPS noise: about ±3 m in each direction.
    const ll = proj.toLatLon(loc.x + (rng() - 0.5) * 6, loc.y + (rng() - 0.5) * 6);
    lat = ll.lat; lon = ll.lon;
    hdop = 0.7 + rng() * 1.3;
  }
  const fast = cow.nearFence();
  const p = {
    measuredAt: Math.floor(tMs / 1000), lat, lon, shelterId: loc.shelterId, hdop,
    walkMin: act.walkMin, lieMin: act.lieMin, motionIndex: act.motionIndex, batteryMv: cow.batteryMv,
    flags: { fixOk: outdoors, outsideFence: cow.outsideFence(), fastMode: fast, buffered: false, lowBattery: cow.batteryMv < LOW_BATTERY_MV },
  };
  c.fcnt += 1;
  const build = (obj) => codec.buildFrame({ devEui: c.dev.dev_eui, fcnt: c.fcnt, fport: codec.FPORT.COLLAR, payload: codec.encodeCollarPayload(obj) }, c.dev.key);
  const frame = maybeInjectFault('collar', c.dev.dev_eui, build(p), p, build);
  transmit(c.dev.dev_eui, frame);
  c.lastTx = tMs;
  c.nextTx = tMs + (fast ? 60 : 300) * 1000;
}

// ---------------------------------------------------------------------------
// Sending one shelter-node message
// ---------------------------------------------------------------------------
function sendShelter(n, tMs) {
  const r = n.model.reading();
  const p = {
    measuredAt: Math.floor(tMs / 1000), tempC: r.tempC, rhPct: r.rhPct, co2Ppm: r.co2Ppm, nh3Ppm: r.nh3Ppm,
    shelterId: n.dev.shelter_id, bleCount: r.bleCount, fwVersion: 3, supplyMv: 12150 + Math.round(rng() * 100),
    uptimeS: Math.floor((tMs - n.bootAt) / 1000),
    flags: { fanOn: n.model.fanOn, fanOverride: n.fanOverride, sensorFault: false, buffered: false },
  };
  n.fcnt += 1;
  const build = (obj) => codec.buildFrame({ devEui: n.dev.dev_eui, fcnt: n.fcnt, fport: codec.FPORT.SHELTER, payload: codec.encodeShelterPayload(obj) }, n.dev.key);
  transmit(n.dev.dev_eui, maybeInjectFault('shelter', n.dev.dev_eui, build(p), p, build));
  n.nextTx = tMs + 60 * 1000;
}

// ---------------------------------------------------------------------------
// Downlinks (gateway -> shelter node): fan commands
// ---------------------------------------------------------------------------
function handleDownlink(devEui, b64) {
  const node = shelterNodes.find((n) => n.dev.dev_eui === devEui);
  if (!node) return;
  try {
    const frame = codec.parseFrame(Buffer.from(b64, 'base64'));
    if (!codec.verifyMic(frame, node.dev.key)) return log.warn(`shelter ${node.dev.shelter_id}: downlink with bad MIC ignored`);
    if (frame.fcnt <= node.downFcnt) return log.warn(`shelter ${node.dev.shelter_id}: replayed downlink ignored`);
    node.downFcnt = frame.fcnt;
    const cmd = codec.decodeDownlinkPayload(frame.payload);
    if (cmd.cmd === codec.CMD.SET_FAN) {
      node.model.fanOn = cmd.value;
      node.fanOverride = cmd.minutes > 0;
      log.info(`shelter ${node.dev.shelter_id}: fan -> ${cmd.value ? 'ON' : 'OFF'}${cmd.minutes ? ` (manual, ${cmd.minutes} min)` : ' (auto)'}`);
    }
  } catch (e) {
    log.warn('bad downlink', e.message);
  }
}

// ---------------------------------------------------------------------------
// Demo / simulation control commands
// ---------------------------------------------------------------------------
function handleControl(msg) {
  const cmd = JSON.parse(msg);
  const collar = cmd.cow && collars.find((c) => c.dev.cow_id === cmd.cow);
  const shelter = cmd.shelter && shelterNodes.find((n) => n.dev.shelter_id === cmd.shelter);
  switch (cmd.cmd) {
    case 'escape': collar.cow.startEscape(); break;
    case 'return': collar.cow.startReturn(); break;
    case 'collar_off': collar.enabled = false; break;
    case 'collar_on': collar.enabled = true; collar.nextTx = clock.now(); break;
    case 'heat': shelter.model.heatTarget = cmd.delta; break;
    case 'nh3_spike': shelter.model.nh3Spike = cmd.ppm; break;
    case 'inject': pendingFault = { kind: cmd.kind, kinds: cmd.kind === 'sensor_spike' ? ['shelter'] : cmd.kind === 'bad_mic' ? ['collar', 'shelter'] : ['collar'] }; break;
    default: return log.warn('unknown control command', cmd);
  }
  log.info('scenario command:', JSON.stringify(cmd));
}

radio.on('message', (topic, buf) => {
  try {
    if (topic === 'farm/sim/control') return handleControl(buf.toString());
    if (topic.startsWith('farm/lora/down/')) return handleDownlink(topic.split('/').pop(), buf.toString());
  } catch (e) {
    log.warn('message handling failed', e.message);
  }
});

// ---------------------------------------------------------------------------
// Main loop: advance the physics in 10 s simulated steps up to "now",
// and transmit whenever a node's next transmission time has passed.
// ---------------------------------------------------------------------------
let simT = clock.now();
setInterval(() => {
  if (!radio.connected) return;
  const target = clock.now();
  while (simT < target) {
    const dt = Math.min(STEP_S, (target - simT) / 1000);
    simT += dt * 1000;
    const cowsIn = { 1: 0, 2: 0, 3: 0 };
    for (const c of collars) {
      c.cow.step(dt, simT);
      const loc = c.cow.location();
      if (loc.shelterId) cowsIn[loc.shelterId] += 1;
      // A collar switches to fast mode as soon as it gets close to the fence.
      if (c.cow.nearFence() && c.nextTx - c.lastTx > 60000) c.nextTx = Math.max(simT, Math.min(c.nextTx, c.lastTx + 60000));
      if (c.enabled && simT >= c.nextTx) sendCollar(c, c.nextTx);
      else if (!c.enabled && simT >= c.nextTx) { c.cow.collectActivity(); c.nextTx += 300000; } // collar dead: nothing sent
    }
    for (const n of shelterNodes) {
      n.model.step(dt, simT, cowsIn[n.dev.shelter_id]);
      if (simT >= n.nextTx) sendShelter(n, n.nextTx);
    }
  }
}, 100);

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
