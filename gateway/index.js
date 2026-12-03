/**
 * gateway/index.js — EDGE GATEWAY (network layer)
 * -----------------------------------------------
 * Wires the four gateway roles together:
 *
 *   radio broker (aedes, port 1885)          <- simulator publishes binary frames
 *        |  farm/lora/up/<devEUI>
 *        v
 *   Pipeline   (role 1 translation + role 2 filtering)      gateway/pipeline.js
 *        |
 *        +--> RulesEngine (role 4 local alerts, fan control)  gateway/rules.js
 *        |         |  fan commands -> farm/lora/down/<devEUI> (signed downlink)
 *        v         v
 *   StoreForward (role 3: buffer in SQLite while offline)     gateway/store-forward.js
 *        |
 *        v  MQTT QoS 1 over the "internet"
 *   cloud broker (port 1884) topics farm/cloud/telemetry, farm/cloud/alerts
 *
 * It also serves a small local console on http://localhost:3001 that keeps
 * working when the internet is down (farm staff on the farm LAN), and an API
 * to simulate "internet down / up".
 */
const path = require('path');
const fs = require('fs');
const net = require('net');
const mqtt = require('mqtt');
const express = require('express');
const { Aedes } = require('aedes');
const { farm, devices, settings, deviceByEui } = require('../shared/config');
const clock = require('../shared/clock');
const codec = require('../shared/codec');
const { makeLogger } = require('../shared/log');
const { openGatewayDb } = require('./db');
const { Pipeline } = require('./pipeline');
const { RulesEngine } = require('./rules');
const { StoreForward } = require('./store-forward');

const log = makeLogger('gateway');
const TOPIC_TELEMETRY = 'farm/cloud/telemetry';
const TOPIC_ALERTS = 'farm/cloud/alerts';
const TOPIC_STATUS = `farm/cloud/gateway/${settings.gatewayId}/status`;
const TOPIC_COMMANDS = `farm/cloud/commands/${settings.gatewayId}`;

fs.mkdirSync(settings.dataDir, { recursive: true });
const db = openGatewayDb(path.join(settings.dataDir, 'gateway.db'));
const pipeline = new Pipeline({ db, deviceByEui, farm });
const rules = new RulesEngine({
  cowIds: devices.collars.map((c) => c.cow_id),
  shelterIds: devices.shelter_nodes.map((s) => s.shelter_id),
  startMs: clock.now(),
});

const stats = { rx: 0, ok: 0, rejected_values: 0, rejected_frames: 0, alerts_raised: 0, downlinks: 0 };
const recentRejects = [];

// ===========================================================================
// Cloud link (the farm's internet connection) + simulated outage switch
// ===========================================================================
let cloudClient = null;
let internetUp = true; // simulation switch

function connectCloud() {
  if (!internetUp || cloudClient) return;
  cloudClient = mqtt.connect(`mqtt://127.0.0.1:${settings.cloudMqttPort}`, {
    clientId: `gateway-${settings.gatewayId}`,
    username: settings.gatewayId,
    password: process.env.GATEWAY_MQTT_PASSWORD || 'gw01-demo-secret', // gateway authenticates to the cloud
    reconnectPeriod: 2000,
    connectTimeout: 5000,
    // Last Will: if the gateway vanishes without saying goodbye, the broker
    // itself tells the cloud that the gateway is offline.
    will: { topic: TOPIC_STATUS, payload: JSON.stringify({ online: false }), qos: 1, retain: true },
  });
  cloudClient.on('connect', () => {
    log.info('cloud link UP');
    cloudClient.subscribe(TOPIC_COMMANDS, { qos: 1 });
    publishStatus();
    sf.setOnline(true);
  });
  cloudClient.on('close', () => sf.setOnline(false));
  cloudClient.on('error', (e) => log.warn('cloud link error:', e.message));
  cloudClient.on('message', (topic, buf) => {
    if (topic === TOPIC_COMMANDS) handleCloudCommand(buf.toString());
  });
}

function setInternet(up) {
  if (up === internetUp) return;
  internetUp = up;
  if (!up) {
    log.warn('>>> INTERNET DOWN (simulated): buffering locally, local rules keep running');
    sf.setOnline(false);
    if (cloudClient) cloudClient.end(true); // force-close: no DISCONNECT packet -> broker fires the Last Will
    cloudClient = null;
  } else {
    log.info('>>> INTERNET UP (simulated): reconnecting to the cloud');
    connectCloud();
  }
}

/** Publish with QoS 1; resolves on PUBACK, rejects on error or 5 s timeout. */
function publishToCloud(topic, obj) {
  return new Promise((resolve, reject) => {
    if (!cloudClient || !cloudClient.connected) return reject(new Error('cloud link down'));
    const timer = setTimeout(() => reject(new Error('PUBACK timeout')), 5000);
    cloudClient.publish(topic, JSON.stringify(obj), { qos: 1 }, (err) => {
      clearTimeout(timer);
      err ? reject(err) : resolve();
    });
  });
}

const sf = new StoreForward({ db, publish: publishToCloud, now: clock.now, log });

function publishStatus() {
  if (!cloudClient || !cloudClient.connected) return;
  cloudClient.publish(TOPIC_STATUS, JSON.stringify({ online: true, buffered: sf.count(), stats, at: clock.isoSec(clock.now()) }), { qos: 0, retain: true });
}

// ===========================================================================
// Radio side: the embedded MQTT broker stands in for the LoRa air interface
// ===========================================================================
let radio;

function handleUplink(devEui, b64) {
  const rxMs = clock.now();
  stats.rx += 1;
  const msg = pipeline.process(devEui, b64, rxMs); // roles 1 + 2

  if (msg.msg_type === 'reject') {
    stats.rejected_frames += 1;
    recentRejects.unshift({ at: msg.gateway_rx_at, device_id: msg.device_id, reason: msg.reject_reason });
    recentRejects.length = Math.min(recentRejects.length, 20);
    log.warn(`REJECTED frame from ${msg.device_id}: ${msg.reject_reason}`);
    sf.send(TOPIC_TELEMETRY, msg, rxMs);
    return;
  }

  if (msg.quality === 'rejected') {
    stats.rejected_values += 1;
    recentRejects.unshift({ at: msg.gateway_rx_at, device_id: msg.device_id, reason: msg.reject_reason });
    recentRejects.length = Math.min(recentRejects.length, 20);
    log.warn(`quality=rejected ${msg.cow_id || 'shelter ' + msg.shelter_id} seq ${msg.seq}: ${msg.reject_reason}`);
  } else stats.ok += 1;

  let actions;
  if (msg.msg_type === 'collar') {
    actions = rules.onCollar(msg, rxMs);
  } else {
    Object.assign(msg, rules.fanMode(msg.shelter_id, rxMs)); // add fan mode (auto/manual)
    actions = rules.onShelter(msg);
  }
  sf.send(TOPIC_TELEMETRY, msg, Date.parse(msg.measured_at)); // role 3
  runActions(actions);
}

const qAlertIns = db.prepare(`INSERT OR IGNORE INTO local_alerts (alert_id, type, severity, subject, message, raised_at) VALUES (?, ?, ?, ?, ?, ?)`);
const qAlertClr = db.prepare('UPDATE local_alerts SET cleared_at = ? WHERE alert_id = ?');

/** Execute the actions returned by the rules engine (role 4). */
function runActions(actions) {
  for (const a of actions) {
    if (a.type === 'raise') {
      const al = a.alert;
      stats.alerts_raised += 1;
      qAlertIns.run(al.alert_id, al.type, al.severity, al.cow_id || `shelter ${al.shelter_id}`, al.message, Date.parse(al.raised_at));
      log.warn(`ALERT [${al.severity}] ${al.message}${sf.online ? '' : '  (cloud offline: alert kept locally + buffered)'}`);
      sf.send(TOPIC_ALERTS, al, Date.parse(al.raised_at));
    } else if (a.type === 'clear') {
      qAlertClr.run(Date.parse(a.cleared_at), a.alert_id);
      log.info(`alert cleared: ${a.alert_type}`);
      sf.send(TOPIC_ALERTS, { event: 'clear', alert_id: a.alert_id, type: a.alert_type, cleared_at: a.cleared_at }, Date.parse(a.cleared_at));
    } else if (a.type === 'fan') {
      sendFanCommand(a.shelter_id, a.on, a.minutes, a.reason);
    }
  }
}

/** Signed downlink to a shelter node (same frame format, FPort 10). */
function sendFanCommand(shelterId, on, minutes, reason) {
  const node = devices.shelter_nodes.find((s) => s.shelter_id === shelterId);
  db.prepare(`INSERT INTO device_state (dev_eui, down_fcnt) VALUES (?, 1)
    ON CONFLICT(dev_eui) DO UPDATE SET down_fcnt = down_fcnt + 1`).run(node.dev_eui);
  const fcnt = db.prepare('SELECT down_fcnt FROM device_state WHERE dev_eui = ?').get(node.dev_eui).down_fcnt;
  const payload = codec.encodeDownlinkPayload({ cmd: codec.CMD.SET_FAN, value: on, minutes });
  const frame = codec.buildFrame({ devEui: node.dev_eui, fcnt, fport: codec.FPORT.DOWNLINK, payload }, node.key);
  radio.publish({ topic: `farm/lora/down/${node.dev_eui}`, payload: Buffer.from(frame.toString('base64')), qos: 0, retain: false, cmd: 'publish', dup: false }, () => {});
  stats.downlinks += 1;
  log.info(`DOWNLINK shelter ${shelterId}: fan ${on ? 'ON' : 'OFF'}${minutes ? ` for ${minutes} min` : ''} — ${reason}`);
}

/** Commands from the cloud (manual fan override by the farm owner). */
function handleCloudCommand(text) {
  try {
    const c = JSON.parse(text);
    if (c.cmd === 'fan') {
      log.info(`cloud command: fan shelter ${c.shelter_id} ${c.mode === 'auto' ? 'AUTO' : c.on ? 'ON' : 'OFF'} by ${c.requested_by}`);
      runActions(rules.setOverride(c.shelter_id, c, clock.now()));
    }
  } catch (e) {
    log.warn('bad cloud command', e.message);
  }
}

// ===========================================================================
// Local console + simulation API (farm LAN, works without internet)
// ===========================================================================
function startHttp() {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));
  app.get('/api/status', (req, res) => {
    const now = clock.now();
    res.json({
      gateway_id: settings.gatewayId,
      sim_now: clock.isoSec(now),
      internet_up: internetUp,
      cloud_connected: !!(cloudClient && cloudClient.connected),
      buffered: sf.count(),
      stats: { ...stats, ...sf.stats },
      rules: rules.snapshot(now),
      local_alerts: db.prepare('SELECT * FROM local_alerts ORDER BY raised_at DESC LIMIT 20').all()
        .map((a) => ({ ...a, raised_at: clock.isoSec(a.raised_at), cleared_at: a.cleared_at ? clock.isoSec(a.cleared_at) : null })),
      recent_rejects: recentRejects,
    });
  });
  // Simulation switch: POST {"up": false} = internet down, {"up": true} = back up, {} = toggle.
  app.post('/api/sim/internet', (req, res) => {
    const up = typeof req.body?.up === 'boolean' ? req.body.up : !internetUp;
    setInternet(up);
    res.json({ internet_up: internetUp, buffered: sf.count() });
  });
  app.listen(settings.gatewayHttpPort, '127.0.0.1', () => log.info(`local console on http://localhost:${settings.gatewayHttpPort}`));
}

// ===========================================================================
// Start
// ===========================================================================
async function main() {
  radio = await Aedes.createBroker({ id: 'radio' });
  radio.on('publish', (packet, client) => {
    if (!client) return; // our own downlinks
    const m = /^farm\/lora\/up\/([0-9A-Fa-f]{16})$/.exec(packet.topic);
    if (m) {
      try { handleUplink(m[1], packet.payload.toString()); }
      catch (e) { log.error('uplink handling failed', e); }
    }
  });
  await new Promise((resolve, reject) => {
    const srv = net.createServer(radio.handle);
    srv.once('error', reject);
    srv.listen(settings.radioMqttPort, '127.0.0.1', resolve);
  });
  log.info(`radio broker (LoRa air interface) listening on mqtt://localhost:${settings.radioMqttPort}`);

  const pending = sf.count();
  if (pending) log.info(`${pending} messages still in the buffer from before the restart`);
  connectCloud();
  startHttp();

  // Missing/stale timer: every 60 s of simulated time (role 4).
  clock.everySim(60 * 1000, () => runActions(rules.tick(clock.now())));
  // Heartbeat status to the cloud + a short summary in the console.
  setInterval(publishStatus, 5000);
  setInterval(() => log.info(`rx ${stats.rx} | ok ${stats.ok} | rejected ${stats.rejected_frames + stats.rejected_values} | buffered now ${sf.count()} | internet ${internetUp ? 'UP' : 'DOWN'}`), 30000);
}

main().catch((e) => {
  log.error(e.code === 'EADDRINUSE' ? `port in use (${e.message}). Is another copy running, or another MQTT broker on that port? Set RADIO_MQTT_PORT.` : e);
  process.exit(1);
});
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
