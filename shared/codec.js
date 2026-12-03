/**
 * shared/codec.js
 * ---------------
 * Binary encoding of the radio packets, imitating a LoRaWAN uplink.
 *
 * Every radio FRAME looks like this (all integers big-endian):
 *
 *   | Bytes        | Field     | Meaning                                         |
 *   |--------------|-----------|-------------------------------------------------|
 *   | 0–7          | DevEUI    | 8-byte device identifier                        |
 *   | 8–11         | FCnt      | uint32 frame counter (sequence number)          |
 *   | 12           | FPort     | 1 = collar, 2 = shelter node, 10 = downlink cmd |
 *   | 13 … n-5     | payload   | 18 B (collar), 24 B (shelter), 4 B (downlink)   |
 *   | n-4 … n-1    | MIC       | HMAC-SHA256(key, bytes 0…n-5), first 4 bytes    |
 *
 * The MIC (Message Integrity Code) plays the role of the LoRaWAN MIC: only a
 * sender that knows the device's secret key can produce a valid MIC, and since
 * the frame counter is inside the signed part, an attacker cannot change it
 * either. (Real LoRaWAN also AES-encrypts the payload; we only do integrity.)
 */
const crypto = require('crypto');

const FPORT = { COLLAR: 1, SHELTER: 2, DOWNLINK: 10 };
const HEADER_LEN = 13;
const MIC_LEN = 4;
const COLLAR_LEN = 18;
const SHELTER_LEN = 24;
const DOWNLINK_LEN = 4;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------------------
// Collar payload (18 bytes)
// ---------------------------------------------------------------------------
//  0–3  measured_at   uint32 Unix seconds
//  4–7  latitude      int32  degrees × 10^7   (0 when no GPS fix)
//  8–11 longitude     int32  degrees × 10^7   (0 when no GPS fix)
//  12   shelter_id    uint8  0 = outdoors, 1–3 = inside shelter (BLE beacon)
//  13   hdop          uint8  HDOP × 10
//  14   activity      bits 0–2 walking minutes, bits 3–5 lying minutes
//  15   motion index  uint8
//  16   battery       uint8  (mV − 2500) / 10
//  17   flags         bit0 fix OK, bit1 outside fence, bit2 fast mode,
//                     bit3 buffered, bit4 low battery
function encodeCollarPayload(d) {
  const b = Buffer.alloc(COLLAR_LEN);
  b.writeUInt32BE(d.measuredAt >>> 0, 0);
  b.writeInt32BE(Math.round((d.lat || 0) * 1e7), 4);
  b.writeInt32BE(Math.round((d.lon || 0) * 1e7), 8);
  b.writeUInt8(clamp(d.shelterId || 0, 0, 255), 12);
  b.writeUInt8(clamp(Math.round((d.hdop || 0) * 10), 0, 255), 13);
  b.writeUInt8((clamp(d.walkMin, 0, 7) & 0x07) | ((clamp(d.lieMin, 0, 7) & 0x07) << 3), 14);
  b.writeUInt8(clamp(Math.round(d.motionIndex), 0, 255), 15);
  b.writeUInt8(clamp(Math.round((d.batteryMv - 2500) / 10), 0, 255), 16);
  const f = d.flags || {};
  b.writeUInt8(
    (f.fixOk ? 1 : 0) | (f.outsideFence ? 2 : 0) | (f.fastMode ? 4 : 0) | (f.buffered ? 8 : 0) | (f.lowBattery ? 16 : 0),
    17
  );
  return b;
}

function decodeCollarPayload(b) {
  if (b.length !== COLLAR_LEN) throw new Error(`collar payload must be ${COLLAR_LEN} bytes, got ${b.length}`);
  const act = b.readUInt8(14);
  const flags = b.readUInt8(17);
  return {
    measuredAt: b.readUInt32BE(0),
    lat: b.readInt32BE(4) / 1e7,
    lon: b.readInt32BE(8) / 1e7,
    shelterId: b.readUInt8(12),
    hdop: b.readUInt8(13) / 10,
    walkMin: act & 0x07,
    lieMin: (act >> 3) & 0x07,
    motionIndex: b.readUInt8(15),
    batteryMv: b.readUInt8(16) * 10 + 2500,
    flags: {
      fixOk: !!(flags & 1),
      outsideFence: !!(flags & 2),
      fastMode: !!(flags & 4),
      buffered: !!(flags & 8),
      lowBattery: !!(flags & 16),
    },
  };
}

// ---------------------------------------------------------------------------
// Shelter node payload (24 bytes) — our own design, documented in README
// ---------------------------------------------------------------------------
//  0–3   measured_at  uint32 Unix seconds
//  4–5   temp_c       int16  °C × 100     (−327.68 … 327.67)
//  6–7   rh_pct       uint16 % × 100
//  8–9   co2_ppm      uint16 ppm
//  10–11 nh3_ppm      uint16 ppm × 100
//  12    shelter_id   uint8
//  13    flags        bit0 fan on, bit1 fan manual override, bit2 sensor fault, bit3 buffered
//  14    ble_count    uint8  number of collars heard by the shelter's BLE beacon
//  15    fw_version   uint8
//  16–17 supply_mv    uint16 mains/solar supply voltage, mV
//  18–21 uptime_s     uint32 seconds since node boot
//  22–23 reserved     0x0000
function encodeShelterPayload(d) {
  const b = Buffer.alloc(SHELTER_LEN);
  b.writeUInt32BE(d.measuredAt >>> 0, 0);
  b.writeInt16BE(clamp(Math.round(d.tempC * 100), -32768, 32767), 4);
  b.writeUInt16BE(clamp(Math.round(d.rhPct * 100), 0, 65535), 6);
  b.writeUInt16BE(clamp(Math.round(d.co2Ppm), 0, 65535), 8);
  b.writeUInt16BE(clamp(Math.round(d.nh3Ppm * 100), 0, 65535), 10);
  b.writeUInt8(d.shelterId, 12);
  const f = d.flags || {};
  b.writeUInt8((f.fanOn ? 1 : 0) | (f.fanOverride ? 2 : 0) | (f.sensorFault ? 4 : 0) | (f.buffered ? 8 : 0), 13);
  b.writeUInt8(clamp(d.bleCount || 0, 0, 255), 14);
  b.writeUInt8(d.fwVersion || 1, 15);
  b.writeUInt16BE(clamp(d.supplyMv || 0, 0, 65535), 16);
  b.writeUInt32BE((d.uptimeS || 0) >>> 0, 18);
  return b;
}

function decodeShelterPayload(b) {
  if (b.length !== SHELTER_LEN) throw new Error(`shelter payload must be ${SHELTER_LEN} bytes, got ${b.length}`);
  const flags = b.readUInt8(13);
  return {
    measuredAt: b.readUInt32BE(0),
    tempC: b.readInt16BE(4) / 100,
    rhPct: b.readUInt16BE(6) / 100,
    co2Ppm: b.readUInt16BE(8),
    nh3Ppm: b.readUInt16BE(10) / 100,
    shelterId: b.readUInt8(12),
    flags: { fanOn: !!(flags & 1), fanOverride: !!(flags & 2), sensorFault: !!(flags & 4), buffered: !!(flags & 8) },
    bleCount: b.readUInt8(14),
    fwVersion: b.readUInt8(15),
    supplyMv: b.readUInt16BE(16),
    uptimeS: b.readUInt32BE(18),
  };
}

// ---------------------------------------------------------------------------
// Downlink command payload (4 bytes): gateway -> shelter node
// ---------------------------------------------------------------------------
//  0    command   0x01 = set fan
//  1    value     0 = OFF, 1 = ON
//  2–3  minutes   uint16 manual override duration (0 = automatic control)
const CMD = { SET_FAN: 0x01 };
function encodeDownlinkPayload({ cmd, value, minutes = 0 }) {
  const b = Buffer.alloc(DOWNLINK_LEN);
  b.writeUInt8(cmd, 0);
  b.writeUInt8(value ? 1 : 0, 1);
  b.writeUInt16BE(clamp(minutes, 0, 65535), 2);
  return b;
}
function decodeDownlinkPayload(b) {
  if (b.length !== DOWNLINK_LEN) throw new Error('bad downlink length');
  return { cmd: b.readUInt8(0), value: b.readUInt8(1) === 1, minutes: b.readUInt16BE(2) };
}

// ---------------------------------------------------------------------------
// Frame + MIC
// ---------------------------------------------------------------------------
function computeMic(signedPart, keyHex) {
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update(signedPart).digest().subarray(0, MIC_LEN);
}

/** Build header + payload + MIC. Returns a Buffer. */
function buildFrame({ devEui, fcnt, fport, payload }, keyHex) {
  const header = Buffer.alloc(HEADER_LEN);
  Buffer.from(devEui, 'hex').copy(header, 0);
  header.writeUInt32BE(fcnt >>> 0, 8);
  header.writeUInt8(fport, 12);
  const signed = Buffer.concat([header, payload]);
  return Buffer.concat([signed, computeMic(signed, keyHex)]);
}

/** Split a frame into its parts. Throws if it is too short to be a frame. */
function parseFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_LEN + MIC_LEN + 1) throw new Error('frame too short');
  return {
    devEui: buf.subarray(0, 8).toString('hex').toUpperCase(),
    fcnt: buf.readUInt32BE(8),
    fport: buf.readUInt8(12),
    payload: buf.subarray(HEADER_LEN, buf.length - MIC_LEN),
    mic: buf.subarray(buf.length - MIC_LEN),
    signed: buf.subarray(0, buf.length - MIC_LEN),
  };
}

/** Constant-time comparison of the received MIC with the expected one. */
function verifyMic(frame, keyHex) {
  const expected = computeMic(frame.signed, keyHex);
  return frame.mic.length === MIC_LEN && crypto.timingSafeEqual(expected, frame.mic);
}

module.exports = {
  FPORT, CMD, COLLAR_LEN, SHELTER_LEN,
  encodeCollarPayload, decodeCollarPayload,
  encodeShelterPayload, decodeShelterPayload,
  encodeDownlinkPayload, decodeDownlinkPayload,
  buildFrame, parseFrame, verifyMic, computeMic,
};
