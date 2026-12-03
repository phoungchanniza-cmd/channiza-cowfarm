/**
 * gateway/pipeline.js — GATEWAY ROLES 1 & 2
 * -----------------------------------------
 * Role 1  Protocol translation: binary radio frame  ->  JSON message.
 * Role 2  Filtering / pre-processing:
 *           a) frame must parse and come from a known device
 *           b) MIC (HMAC) must be valid             -> otherwise "bad_mic"
 *           c) frame counter must increase          -> otherwise "replay"
 *           d) values must be in a plausible range  -> otherwise quality "rejected"
 *           e) GPS may not jump faster than 5 m/s   -> otherwise quality "rejected"
 *           f) enrichment: cow_id, THI, outside_fence, gateway_rx_at
 *
 * Nothing is dropped silently: every input produces exactly one output
 * message. Untrustworthy frames (a–c) become msg_type "reject"; decodable
 * frames with bad values keep their data but get quality = "rejected" and a
 * reject_reason, so the cloud can show and audit them.
 *
 * This module is pure logic + the gateway DB, so it is easy to unit-test.
 */
const codec = require('../shared/codec');
const geo = require('../shared/geo');
const { computeTHI } = require('../shared/thi');
const { isoSec, isoMs } = require('../shared/clock');

const MAX_SPEED_MS = 5; // a cow cannot move faster than 5 m/s -> faster "jumps" are GPS errors
const RANGES = {
  temp_c: [-10, 60],
  rh_pct: [0, 100],
  nh3_ppm: [0, 100],
  co2_ppm: [300, 10000],
  battery_mv: [2500, 4500],
};

class Pipeline {
  /**
   * @param {object} o
   * @param {Database} o.db            gateway SQLite (device_state table)
   * @param {Map}      o.deviceByEui   device registry with secret keys
   * @param {object}   o.farm          farm config (geofence polygon, centre)
   */
  constructor({ db, deviceByEui, farm }) {
    this.db = db;
    this.devices = deviceByEui;
    this.farm = farm;
    this.getState = db.prepare('SELECT * FROM device_state WHERE dev_eui = ?');
    this.upsertFcnt = db.prepare(`INSERT INTO device_state (dev_eui, last_fcnt) VALUES (?, ?)
      ON CONFLICT(dev_eui) DO UPDATE SET last_fcnt = excluded.last_fcnt`);
    this.updateFix = db.prepare('UPDATE device_state SET last_lat = ?, last_lon = ?, last_fix_at = ?, jump_rejects = 0 WHERE dev_eui = ?');
    this.bumpJump = db.prepare('UPDATE device_state SET jump_rejects = jump_rejects + 1 WHERE dev_eui = ?');
    this.logReject = db.prepare('INSERT INTO rejects (dev_eui, fcnt, reason, rx_at) VALUES (?, ?, ?, ?)');
  }

  /**
   * Process one uplink.
   * @param {string} topicEui  devEUI taken from the MQTT topic farm/lora/up/<devEUI>
   * @param {string} b64       base64 radio frame
   * @param {number} rxMs      gateway receive time (simulated epoch ms)
   * @returns {object} JSON message (msg_type collar | shelter | reject)
   */
  process(topicEui, b64, rxMs) {
    // --- a) parse the frame --------------------------------------------------
    let frame;
    try {
      frame = codec.parseFrame(Buffer.from(String(b64), 'base64'));
    } catch {
      return this.reject(topicEui, null, 'malformed_frame', rxMs, b64);
    }
    if (frame.devEui !== String(topicEui).toUpperCase()) return this.reject(topicEui, frame.fcnt, 'topic_mismatch', rxMs, b64);
    const dev = this.devices.get(frame.devEui);
    if (!dev) return this.reject(frame.devEui, frame.fcnt, 'unknown_device', rxMs, b64);

    // --- b) integrity: recompute the HMAC with the device key -----------------
    if (!codec.verifyMic(frame, dev.key)) return this.reject(frame.devEui, frame.fcnt, 'bad_mic', rxMs, b64);

    // --- c) replay protection: frame counter must strictly increase ---------
    const st = this.getState.get(frame.devEui);
    if (st && frame.fcnt <= st.last_fcnt) {
      return this.reject(frame.devEui, frame.fcnt, `replay (fcnt ${frame.fcnt} <= ${st.last_fcnt})`, rxMs, b64);
    }
    this.upsertFcnt.run(frame.devEui, frame.fcnt);

    // --- protocol translation + d) e) f) -------------------------------------
    try {
      if (dev.type === 'collar' && frame.fport === codec.FPORT.COLLAR) {
        return this.translateCollar(dev, frame, codec.decodeCollarPayload(frame.payload), rxMs);
      }
      if (dev.type === 'shelter' && frame.fport === codec.FPORT.SHELTER) {
        return this.translateShelter(dev, frame, codec.decodeShelterPayload(frame.payload), rxMs);
      }
      return this.reject(frame.devEui, frame.fcnt, `unexpected_fport ${frame.fport}`, rxMs, b64);
    } catch (e) {
      return this.reject(frame.devEui, frame.fcnt, `decode_error: ${e.message}`, rxMs, b64);
    }
  }

  translateCollar(dev, frame, p, rxMs) {
    const measuredMs = p.measuredAt * 1000;
    const gnss = p.shelterId === 0 && p.flags.fixOk;
    const msg = {
      msg_type: 'collar',
      device_id: dev.dev_eui,
      cow_id: dev.cow_id,
      seq: frame.fcnt,
      measured_at: isoSec(measuredMs),
      gateway_rx_at: isoMs(rxMs),
      location: gnss
        ? { source: 'gnss', lat: +p.lat.toFixed(7), lon: +p.lon.toFixed(7), hdop: p.hdop, shelter_id: null }
        : { source: 'ble', lat: null, lon: null, hdop: null, shelter_id: p.shelterId || null },
      activity: { walk_min: p.walkMin, lie_min: p.lieMin, motion_index: p.motionIndex },
      battery_mv: p.batteryMv,
      flags: { outside_fence: false, fast_mode: p.flags.fastMode, buffered: p.flags.buffered, low_battery: p.flags.lowBattery },
      quality: 'ok',
      reject_reason: null,
    };

    // d) range checks
    const problems = [];
    if (p.batteryMv < RANGES.battery_mv[0] || p.batteryMv > RANGES.battery_mv[1]) problems.push('battery_out_of_range');
    if (p.walkMin + p.lieMin > 5) problems.push('activity_out_of_range');

    if (gnss) {
      // Plausibility: the fix must be within 5 km of the farm.
      if (geo.distanceM(p.lat, p.lon, this.farm.center.lat, this.farm.center.lon) > 5000) problems.push('position_far_from_farm');
      // e) GPS jump filter: speed between this fix and the last accepted fix.
      const st = this.getState.get(dev.dev_eui);
      if (st && st.last_fix_at != null && measuredMs > st.last_fix_at) {
        const dist = geo.distanceM(st.last_lat, st.last_lon, p.lat, p.lon);
        const speed = dist / ((measuredMs - st.last_fix_at) / 1000);
        // After 3 jumps in a row we accept the new place (maybe the old fix was the bad one).
        if (speed > MAX_SPEED_MS && st.jump_rejects < 3) problems.push(`gps_jump (${speed.toFixed(1)} m/s)`);
      }
      // f) enrichment: is the fix outside the permitted area?
      msg.flags.outside_fence = !geo.pointInPolygon(p.lat, p.lon, this.farm.geofence.polygon);
    }

    if (problems.length) {
      msg.quality = 'rejected';
      msg.reject_reason = problems.join(', ');
      if (problems.some((x) => x.startsWith('gps_jump'))) this.bumpJump.run(dev.dev_eui);
      this.logReject.run(dev.dev_eui, frame.fcnt, msg.reject_reason, rxMs);
    } else if (gnss) {
      this.updateFix.run(p.lat, p.lon, measuredMs, dev.dev_eui);
    }
    return msg;
  }

  translateShelter(dev, frame, p, rxMs) {
    const msg = {
      msg_type: 'shelter',
      device_id: dev.dev_eui,
      shelter_id: dev.shelter_id,
      seq: frame.fcnt,
      measured_at: isoSec(p.measuredAt * 1000),
      gateway_rx_at: isoMs(rxMs),
      temp_c: +p.tempC.toFixed(2),
      rh_pct: +p.rhPct.toFixed(1),
      co2_ppm: p.co2Ppm,
      nh3_ppm: +p.nh3Ppm.toFixed(2),
      thi: null,
      fan_on: p.flags.fanOn,
      fan_override: p.flags.fanOverride,
      ble_count: p.bleCount,
      supply_mv: p.supplyMv,
      uptime_s: p.uptimeS,
      flags: { buffered: p.flags.buffered, sensor_fault: p.flags.sensorFault },
      quality: 'ok',
      reject_reason: null,
    };
    const problems = [];
    for (const k of ['temp_c', 'rh_pct', 'nh3_ppm', 'co2_ppm']) {
      const [lo, hi] = RANGES[k];
      if (!(msg[k] >= lo && msg[k] <= hi)) problems.push(`${k}_out_of_range (${msg[k]})`);
    }
    if (problems.length) {
      msg.quality = 'rejected';
      msg.reject_reason = problems.join(', ');
      this.logReject.run(dev.dev_eui, frame.fcnt, msg.reject_reason, rxMs);
    } else {
      msg.thi = computeTHI(msg.temp_c, msg.rh_pct); // enrichment at the edge
    }
    return msg;
  }

  /** Untrusted frame: forward only metadata so the cloud can audit it. */
  reject(devEui, fcnt, reason, rxMs, b64) {
    this.logReject.run(devEui, fcnt, reason, rxMs);
    return {
      msg_type: 'reject',
      device_id: devEui,
      seq: fcnt,
      gateway_rx_at: isoMs(rxMs),
      quality: 'rejected',
      reject_reason: reason,
      raw_b64: String(b64).slice(0, 120),
    };
  }
}

module.exports = { Pipeline, RANGES, MAX_SPEED_MS };
