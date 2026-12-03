// Gateway roles 1 + 2: translation to JSON, HMAC rejection, replay rejection,
// range checks and the GPS jump filter.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openGatewayDb } = require('../gateway/db');
const { Pipeline } = require('../gateway/pipeline');
const { deviceByEui, farm } = require('../shared/config');
const { collar, shelterNode, T0, LAT, LON, collarFrameB64, shelterFrameB64 } = require('./helpers');

const newPipeline = () => new Pipeline({ db: openGatewayDb(':memory:'), deviceByEui, farm });

test('valid collar frame becomes the cloud JSON format', () => {
  const p = newPipeline();
  const msg = p.process(collar.dev_eui, collarFrameB64(5521), T0 + 2314);
  assert.equal(msg.msg_type, 'collar');
  assert.equal(msg.quality, 'ok');
  assert.equal(msg.device_id, collar.dev_eui);
  assert.equal(msg.cow_id, 'COW-017');
  assert.equal(msg.seq, 5521);
  assert.equal(msg.measured_at, '2026-12-03T08:00:00Z');
  assert.equal(msg.gateway_rx_at, '2026-12-03T08:00:02.314Z');
  assert.deepEqual(msg.location, { source: 'gnss', lat: LAT, lon: LON, hdop: 1.2, shelter_id: null });
  assert.deepEqual(msg.activity, { walk_min: 3, lie_min: 0, motion_index: 142 });
  assert.equal(msg.battery_mv, 3810);
  assert.equal(msg.flags.outside_fence, false);
  assert.equal(msg.flags.buffered, false);
});

test('shelter (BLE) location has no GPS', () => {
  const msg = newPipeline().process(collar.dev_eui, collarFrameB64(1, { shelterId: 2, lat: 0, lon: 0, hdop: 0, flags: { fixOk: false } }), T0);
  assert.deepEqual(msg.location, { source: 'ble', lat: null, lon: null, hdop: null, shelter_id: 2 });
});

test('HMAC: a tampered frame is rejected (not dropped silently)', () => {
  const buf = Buffer.from(collarFrameB64(1), 'base64');
  buf[16] ^= 0xff; // change the latitude
  const msg = newPipeline().process(collar.dev_eui, buf.toString('base64'), T0);
  assert.equal(msg.msg_type, 'reject');
  assert.equal(msg.quality, 'rejected');
  assert.equal(msg.reject_reason, 'bad_mic');
});

test('HMAC: a frame signed with another device key is rejected', () => {
  const other = require('../shared/config').devices.collars[0];
  const forged = collarFrameB64(1, {}, { ...collar, key: other.key });
  assert.equal(newPipeline().process(collar.dev_eui, forged, T0).reject_reason, 'bad_mic');
});

test('replay: the same or an older frame counter is rejected', () => {
  const p = newPipeline();
  assert.equal(p.process(collar.dev_eui, collarFrameB64(10), T0).quality, 'ok');
  const again = p.process(collar.dev_eui, collarFrameB64(10), T0 + 1000);
  assert.equal(again.msg_type, 'reject');
  assert.match(again.reject_reason, /^replay/);
  assert.match(p.process(collar.dev_eui, collarFrameB64(9), T0 + 2000).reject_reason, /^replay/);
  assert.equal(p.process(collar.dev_eui, collarFrameB64(11, { measuredAt: T0 / 1000 + 300 }), T0 + 300000).quality, 'ok');
});

test('range check: temperature 85 °C and NH3 250 ppm are marked rejected, THI not computed', () => {
  const msg = newPipeline().process(shelterNode.dev_eui, shelterFrameB64(1, { tempC: 85, nh3Ppm: 250 }), T0);
  assert.equal(msg.msg_type, 'shelter');
  assert.equal(msg.quality, 'rejected');
  assert.match(msg.reject_reason, /temp_c_out_of_range/);
  assert.match(msg.reject_reason, /nh3_ppm_out_of_range/);
  assert.equal(msg.thi, null);
});

test('range check: -10 and 60 °C are still valid, THI is computed', () => {
  const p = newPipeline();
  assert.equal(p.process(shelterNode.dev_eui, shelterFrameB64(1, { tempC: -10 }), T0).quality, 'ok');
  const m = p.process(shelterNode.dev_eui, shelterFrameB64(2, { tempC: 30, rhPct: 70 }), T0);
  assert.equal(m.quality, 'ok');
  assert.equal(m.thi, 81.4);
});

test('GPS jump faster than 5 m/s is rejected; normal movement is accepted', () => {
  const p = newPipeline();
  const t = T0 / 1000;
  assert.equal(p.process(collar.dev_eui, collarFrameB64(1, { measuredAt: t }), T0).quality, 'ok');
  // +0.001° lat ≈ 110 m in 5 min = 0.37 m/s -> fine
  assert.equal(p.process(collar.dev_eui, collarFrameB64(2, { measuredAt: t + 300, lat: LAT + 0.001 }), T0).quality, 'ok');
  // another +0.01° lat ≈ 1.1 km in 60 s = 18 m/s -> GPS error
  const jump = p.process(collar.dev_eui, collarFrameB64(3, { measuredAt: t + 360, lat: LAT + 0.011 }), T0);
  assert.equal(jump.quality, 'rejected');
  assert.match(jump.reject_reason, /gps_jump/);
  // the next good fix is compared with the last ACCEPTED fix and passes
  assert.equal(p.process(collar.dev_eui, collarFrameB64(4, { measuredAt: t + 420, lat: LAT + 0.00105 }), T0).quality, 'ok');
});

test('fix outside the fence gets flags.outside_fence = true', () => {
  const msg = newPipeline().process(collar.dev_eui, collarFrameB64(1, { lon: LON + 0.0028 }), T0); // ~300 m east
  assert.equal(msg.flags.outside_fence, true);
});
