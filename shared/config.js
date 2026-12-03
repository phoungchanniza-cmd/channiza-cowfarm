/**
 * shared/config.js
 * ----------------
 * One place that loads the static farm configuration (fence + shelters),
 * the device registry (collar <-> cow, per-device secret keys) and the
 * runtime settings (ports, time acceleration) from environment variables.
 *
 * Every component (simulator, gateway, cloud) requires this file, so they
 * all agree on the same farm geometry and device list.
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const farm = readJson('config/farm.json');
const devices = readJson('config/devices.json');

// Runtime settings. Override with environment variables, e.g. TIME_SPEED=120.
const settings = {
  // Simulated-time acceleration: 60 means 1 real second = 1 simulated minute.
  timeSpeed: Number(process.env.TIME_SPEED || 60),
  // MQTT broker that imitates the LoRa radio channel (hosted by the gateway).
  radioMqttPort: Number(process.env.RADIO_MQTT_PORT || 1885),
  // MQTT broker that lives in the cloud (gateway uploads to it over "internet").
  cloudMqttPort: Number(process.env.CLOUD_MQTT_PORT || 1884),
  // Web dashboard + REST API. Hosting services (e.g. Render) tell us the port in PORT.
  cloudHttpPort: Number(process.env.PORT || process.env.CLOUD_HTTP_PORT || 3000),
  // Gateway local console (works even when the internet is down).
  gatewayHttpPort: Number(process.env.GATEWAY_HTTP_PORT || 3001),
  // Folder for SQLite files and runtime state.
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  // Probability that the simulator injects a random fault into a message
  // (bad MIC, replayed frame, GPS glitch, sensor spike) to exercise filtering.
  faultRate: Number(process.env.FAULT_RATE ?? 0.002),
  gatewayId: 'GW-01',
};

// Fast lookups: devEUI -> device description.
const deviceByEui = new Map();
for (const c of devices.collars) deviceByEui.set(c.dev_eui, { ...c, type: 'collar' });
for (const s of devices.shelter_nodes) deviceByEui.set(s.dev_eui, { ...s, type: 'shelter' });

module.exports = { ROOT, farm, devices, settings, deviceByEui };
