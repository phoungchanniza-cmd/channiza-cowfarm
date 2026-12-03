// Payload encode/decode round-trip + MIC (HMAC) behaviour.
const test = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../shared/codec');
const { collar, collarPayload } = require('./helpers');

test('collar payload is exactly 18 bytes and round-trips', () => {
  const p = collarPayload({ walkMin: 2, lieMin: 3, flags: { fixOk: true, outsideFence: true, fastMode: true, buffered: false, lowBattery: true } });
  const buf = codec.encodeCollarPayload(p);
  assert.equal(buf.length, 18);
  const d = codec.decodeCollarPayload(buf);
  assert.equal(d.measuredAt, p.measuredAt);
  assert.ok(Math.abs(d.lat - p.lat) < 1e-7);
  assert.ok(Math.abs(d.lon - p.lon) < 1e-7);
  assert.equal(d.shelterId, 0);
  assert.equal(d.hdop, 1.2);
  assert.equal(d.walkMin, 2);
  assert.equal(d.lieMin, 3);
  assert.equal(d.motionIndex, 142);
  assert.equal(d.batteryMv, 3810);
  assert.deepEqual(d.flags, { fixOk: true, outsideFence: true, fastMode: true, buffered: false, lowBattery: true });
});

test('collar payload byte layout matches the specification', () => {
  const buf = codec.encodeCollarPayload(collarPayload());
  assert.equal(buf.readUInt32BE(0), collarPayload().measuredAt); // bytes 0-3
  assert.equal(buf.readInt32BE(4), Math.round(collarPayload().lat * 1e7)); // latitude x 10^7
  assert.equal(buf.readInt32BE(8), Math.round(collarPayload().lon * 1e7)); // longitude x 10^7
  assert.equal(buf[13], 12); // HDOP x 10
  assert.equal(buf[14], 3); // 3 min walking, 0 lying
  assert.equal(buf[16], 131); // (3810 - 2500) / 10
  assert.equal(buf[17], 0b00001); // fix OK only
});

test('shelter payload is exactly 24 bytes and round-trips (incl. negative temperature)', () => {
  const p = { measuredAt: 1796284800, tempC: -5.25, rhPct: 87.5, co2Ppm: 1520, nh3Ppm: 27.33, shelterId: 2,
    flags: { fanOn: true, fanOverride: true, sensorFault: false, buffered: false }, bleCount: 9, fwVersion: 3, supplyMv: 12150, uptimeS: 86400 };
  const buf = codec.encodeShelterPayload(p);
  assert.equal(buf.length, 24);
  const d = codec.decodeShelterPayload(buf);
  assert.equal(d.tempC, -5.25);
  assert.equal(d.rhPct, 87.5);
  assert.equal(d.co2Ppm, 1520);
  assert.equal(d.nh3Ppm, 27.33);
  assert.equal(d.shelterId, 2);
  assert.deepEqual(d.flags, p.flags);
  assert.equal(d.uptimeS, 86400);
});

test('frame with MIC verifies with the right key and fails with a wrong key or tampering', () => {
  const frameBuf = codec.buildFrame({ devEui: collar.dev_eui, fcnt: 42, fport: 1, payload: codec.encodeCollarPayload(collarPayload()) }, collar.key);
  assert.equal(frameBuf.length, 13 + 18 + 4);
  const f = codec.parseFrame(frameBuf);
  assert.equal(f.devEui, collar.dev_eui);
  assert.equal(f.fcnt, 42);
  assert.ok(codec.verifyMic(f, collar.key));
  assert.ok(!codec.verifyMic(f, '00'.repeat(16)), 'wrong key must fail');
  const tampered = Buffer.from(frameBuf);
  tampered[20] ^= 0x01;
  assert.ok(!codec.verifyMic(codec.parseFrame(tampered), collar.key), 'changed payload must fail');
});

test('downlink command round-trips', () => {
  const d = codec.decodeDownlinkPayload(codec.encodeDownlinkPayload({ cmd: codec.CMD.SET_FAN, value: true, minutes: 240 }));
  assert.deepEqual(d, { cmd: 1, value: true, minutes: 240 });
});
