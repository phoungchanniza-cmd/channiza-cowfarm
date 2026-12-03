/**
 * start.js — one command to start the whole system
 * ------------------------------------------------
 *   npm start       normal run (simulated time starts "now")
 *   npm run demo    scripted classroom scenario (simulated time starts 08:00 today)
 *
 * Steps:
 *   1. Wipe ./data (each run is a fresh demo) and create the cloud database.
 *   2. Seed 7 days of history so the dashboard charts are not empty.
 *   3. Fix the shared simulated clock (passed to every process by env vars).
 *   4. Start three separate Node processes — cloud, gateway, simulator —
 *      just like three separate machines would be in a real deployment.
 *   5. In demo mode, run the scenario script (demo/scenario.js).
 *
 * Environment variables: TIME_SPEED (default 60), FAULT_RATE, PACKET_LOSS,
 * CLOUD_HTTP_PORT (3000), GATEWAY_HTTP_PORT (3001), RADIO_MQTT_PORT (1885),
 * CLOUD_MQTT_PORT (1884).
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const demo = process.argv.includes('--demo');
const ROOT = __dirname;
const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
const speed = Number(process.env.TIME_SPEED || 60);
const TZ_H = 7;

// --- 1. fresh data folder ------------------------------------------------------
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });

// --- simulated start time ---------------------------------------------------------
const realNow = Date.now();
let simOrigin = Math.floor(realNow / 60000) * 60000;
// Demo mode, or SIM_START_HOUR=8 (used on the hosted website): start at that
// local farm time today, so visitors see cows out grazing instead of a night farm.
const startHour = demo ? 8 : process.env.SIM_START_HOUR !== undefined ? Number(process.env.SIM_START_HOUR) : null;
if (startHour !== null) {
  const localMidnight = Math.floor((realNow + TZ_H * 3600e3) / 86400e3) * 86400e3 - TZ_H * 3600e3;
  simOrigin = localMidnight + startHour * 3600e3;
}

// --- 2. seed reference data + history ------------------------------------------------
console.log(`Seeding database with 7 days of history (simulated start ${new Date(simOrigin).toISOString()}) ...`);
const t0 = Date.now();
const { openCloudDb, seedReference } = require('./cloud/db');
const { seedHistory } = require('./cloud/seed-history');
const db = openCloudDb(path.join(dataDir, 'cloud.db'));
seedReference(db, { validFrom: simOrigin - 30 * 86400e3 });
const snapshot = seedHistory(db, { simOrigin });
db.close();
fs.writeFileSync(path.join(dataDir, 'seed-state.json'), JSON.stringify(snapshot));
console.log(`... done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// --- 3. shared simulated clock ----------------------------------------------------------
const env = {
  ...process.env,
  TIME_SPEED: String(speed),
  CLOCK_REAL_ORIGIN: String(Date.now()),
  CLOCK_SIM_ORIGIN: String(simOrigin),
  DATA_DIR: dataDir,
};
if (demo && process.env.FAULT_RATE === undefined) env.FAULT_RATE = '0'; // demo injects its faults on purpose
Object.assign(process.env, env); // so demo/scenario.js (same process) uses the same clock

// --- 4. start the three processes ----------------------------------------------------------
const COLORS = { cloud: '\x1b[36m', gateway: '\x1b[33m', simulator: '\x1b[35m' };
const children = [];
function run(name, script) {
  const child = spawn(process.execPath, [path.join(ROOT, script)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = `${COLORS[name]}[${name.padEnd(9)}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) out.write(prefix + l + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!shuttingDown) console.log(`${prefix}exited with code ${code}`);
  });
  children.push(child);
}

let shuttingDown = false;
function shutdown() {
  shuttingDown = true;
  for (const c of children) c.kill();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

run('cloud', 'cloud/index.js');
run('gateway', 'gateway/index.js');
setTimeout(() => run('simulator', 'simulator/index.js'), 800); // let the brokers start first

setTimeout(() => {
  console.log(`\n  Dashboard:        http://localhost:${process.env.PORT || process.env.CLOUD_HTTP_PORT || 3000}   (owner/owner123, worker/worker123, vet/vet123)`);
  console.log('  Gateway console:  http://localhost:3001   (local farm LAN, works without internet)');
  console.log(`  Time speed:       ${speed}x  (1 real second = ${speed / 60} simulated minute${speed === 60 ? '' : 's'})`);
  console.log('  Stop with Ctrl+C\n');
  if (demo) require('./demo/scenario').run();
}, 1500);
