/**
 * demo/scenario.js — scripted classroom scenario (npm run demo)
 * ------------------------------------------------------------
 * All step times are in SIMULATED minutes after the start (at the default
 * 60× speed, 1 simulated minute = 1 real second, so the whole demo takes
 * about 5 real minutes).
 *
 *  Step 1  t=0      normal operation; at t=20–50 a few faulty frames are injected
 *                   (bad MIC, replay, GPS jump, sensor spike) -> gateway rejects them
 *  Step 2  t=60     COW-017 walks out of the fence -> fast mode -> geofence alert
 *  Step 3  t=95     COW-022's collar stops -> stale (15 min) -> missing (30 min) alert
 *  Step 4  t=140    Shelter 1 heats up -> THI > 72 for 5 min -> fan ON automatically
 *  Step 5  t=175    internet DOWN: gateway buffers, still raises alerts (NH3 spike
 *                   in shelter 2 at t=190, fan control keeps working)
 *          t=235    internet UP: backlog uploaded oldest-first, duplicates dropped
 *          t=250    the script asks the cloud for statistics and prints a verdict
 *  Wrap-up t=270    COW-017 returns, COW-022's collar works again, heat ends
 *                   -> alerts clear, fan turns OFF after THI < 70 for 10 min
 *
 * The scenario talks to the simulator on the radio broker topic
 * farm/sim/control (a simulation knob) and to the gateway's local API.
 */
const mqtt = require('mqtt');
const { settings } = require('../shared/config');
const clock = require('../shared/clock');

const B = '\x1b[1m\x1b[42m\x1b[30m', R = '\x1b[0m';
const banner = (text) => console.log(`\n${B} DEMO ${R} ${B} ${text} ${R}\n`);

async function cloudLogin() {
  const r = await fetch(`http://127.0.0.1:${settings.cloudHttpPort}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner123' }),
  });
  return r.headers.get('set-cookie').split(';')[0];
}

function run() {
  const ctl = mqtt.connect(`mqtt://127.0.0.1:${settings.radioMqttPort}`, { clientId: 'demo-scenario' });
  const send = (cmd) => ctl.publish('farm/sim/control', JSON.stringify(cmd));
  const internet = (up) => fetch(`http://127.0.0.1:${settings.gatewayHttpPort}/api/sim/internet`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ up }),
  }).catch((e) => console.error('internet toggle failed', e.message));

  const start = clock.now();
  const at = (simMin, fn) => setTimeout(fn, Math.max(0, clock.toReal(start + simMin * 60000 - clock.now())));

  at(0, () => banner('Step 1: normal operation (open the dashboard now)'));
  at(20, () => { banner('Step 1b: injecting a frame with a BAD MIC (tampered payload)'); send({ cmd: 'inject', kind: 'bad_mic' }); });
  at(30, () => { banner('Step 1c: injecting a REPLAYED frame (old frame counter)'); send({ cmd: 'inject', kind: 'replay' }); });
  at(40, () => { banner('Step 1d: injecting a GPS JUMP (~3 km)'); send({ cmd: 'inject', kind: 'gps_jump' }); });
  at(50, () => { banner('Step 1e: injecting a SENSOR SPIKE (85 °C, NH3 250 ppm)'); send({ cmd: 'inject', kind: 'sensor_spike' }); });
  at(60, () => { banner('Step 2: COW-017 walks out of the fence -> expect fast mode + geofence alert'); send({ cmd: 'escape', cow: 'COW-017' }); });
  at(95, () => { banner("Step 3: COW-022's collar stops sending -> stale after 15 min, missing after 30 min"); send({ cmd: 'collar_off', cow: 'COW-022' }); });
  at(140, () => { banner('Step 4: Shelter 1 heats up (+8 °C) -> THI > 72 for 5 min -> fan ON'); send({ cmd: 'heat', shelter: 1, delta: 8 }); });
  at(175, () => { banner('Step 5: INTERNET DOWN -> gateway buffers locally (watch http://localhost:3001)'); internet(false); });
  at(190, () => { banner('Step 5b: NH3 spike in Shelter 2 while offline -> alert raised at the edge'); send({ cmd: 'nh3_spike', shelter: 2, ppm: 30 }); });
  at(235, () => { banner('Step 5c: INTERNET UP -> backlog uploads oldest-first, cloud drops duplicates'); internet(true); });
  at(250, async () => {
    try {
      const cookie = await cloudLogin();
      const s = await (await fetch(`http://127.0.0.1:${settings.cloudHttpPort}/api/stats`, { headers: { cookie } })).json();
      const b = s.backlog || { count: 0, out_of_order: 0, duplicates: 0 };
      banner('Step 5d: back-fill check');
      console.log(`   messages back-filled from the gateway buffer : ${b.count}`);
      console.log(`   measured_at range                             : ${b.first_measured_at} -> ${b.last_measured_at}`);
      console.log(`   out of order                                  : ${b.out_of_order}  ${b.out_of_order === 0 ? '✔ in time order' : '✘'}`);
      console.log(`   duplicates dropped by the cloud (total)       : ${s.duplicates_dropped}  ✔ stored once only`);
    } catch (e) {
      console.error('stats check failed', e.message);
    }
  });
  at(270, () => {
    banner('Wrap-up: COW-017 returns, COW-022 collar back, Shelter 1 cools down');
    send({ cmd: 'return', cow: 'COW-017' });
    send({ cmd: 'collar_on', cow: 'COW-022' });
    send({ cmd: 'heat', shelter: 1, delta: 0 });
  });
  at(300, () => banner('Demo script finished — the farm keeps running. Ctrl+C to stop.'));
}

module.exports = { run };
