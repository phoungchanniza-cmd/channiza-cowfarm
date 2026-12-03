/**
 * cloud/ingest.js — storing messages that arrive from the gateway
 * --------------------------------------------------------------
 * 1. De-duplicate: the uplinks table has PRIMARY KEY (device_id, seq).
 *    "INSERT OR IGNORE" tells us whether we have seen this message before;
 *    if yes, it is dropped (the gateway delivers "at least once").
 * 2. Resolve which cow the collar was on at measured_at (device_assignments).
 * 3. Store into the time-series tables with both measured_at and received_at.
 * 4. Track back-fill statistics: are buffered messages arriving in time order?
 *
 * Pure functions over a DB handle + a clock -> easy to unit-test.
 */
class Ingest {
  /**
   * @param {Database} db
   * @param {() => number} now  server clock (simulated ms)
   */
  constructor(db, now) {
    this.db = db;
    this.now = now;
    this.stats = {
      received: 0, stored: 0, duplicates_dropped: 0, rejected_frames: 0, rejected_values: 0,
      buffered_received: 0, buffered_out_of_order: 0, backlog: null,
    };
    this.lastBufferedTs = null;
    const p = (sql) => db.prepare(sql);
    this.q = {
      ledger: p('INSERT OR IGNORE INTO uplinks (device_id, seq, msg_type, measured_at, received_at, buffered) VALUES (?, ?, ?, ?, ?, ?)'),
      assignment: p(`SELECT cow_id FROM device_assignments WHERE dev_eui = ? AND valid_from <= ?
                     AND (valid_to IS NULL OR valid_to > ?) ORDER BY valid_from DESC LIMIT 1`),
      pos: p(`INSERT INTO cow_positions (cow_id, device_id, seq, measured_at, gateway_rx_at, received_at, source, lat, lon, hdop,
              shelter_id, outside_fence, fast_mode, buffered, quality, reject_reason)
              VALUES (@cow_id, @device_id, @seq, @measured_at, @gateway_rx_at, @received_at, @source, @lat, @lon, @hdop,
              @shelter_id, @outside_fence, @fast_mode, @buffered, @quality, @reject_reason)`),
      act: p(`INSERT INTO cow_activity (cow_id, device_id, seq, measured_at, received_at, walk_min, lie_min, motion_index, battery_mv)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      dev: p('UPDATE devices SET battery_mv = COALESCE(?, battery_mv), last_seen_at = MAX(COALESCE(last_seen_at, 0), ?), last_seq = MAX(COALESCE(last_seq, 0), ?) WHERE dev_eui = ?'),
      shelter: p(`INSERT INTO shelter_readings (shelter_id, device_id, seq, measured_at, gateway_rx_at, received_at, temp_c, rh_pct, co2_ppm,
              nh3_ppm, thi, fan_on, fan_mode, ble_count, buffered, quality, reject_reason)
              VALUES (@shelter_id, @device_id, @seq, @measured_at, @gateway_rx_at, @received_at, @temp_c, @rh_pct, @co2_ppm,
              @nh3_ppm, @thi, @fan_on, @fan_mode, @ble_count, @buffered, @quality, @reject_reason)`),
      shelterState: p(`UPDATE shelters SET fan_on = ?, fan_mode = ?, override_until = ? WHERE id = ?
              AND ? >= COALESCE((SELECT MAX(measured_at) FROM shelter_readings WHERE shelter_id = ? AND quality = 'ok'), 0)`),
      reject: p('INSERT INTO rejected_messages (device_id, seq, reason, raw_b64, gateway_rx_at, received_at) VALUES (?, ?, ?, ?, ?, ?)'),
      alertIns: p(`INSERT OR IGNORE INTO alerts (id, type, severity, cow_id, shelter_id, device_id, message, value, raised_at, received_at, buffered)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      alertClr: p('UPDATE alerts SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL'),
    };
  }

  /** Handle one message from topic farm/cloud/telemetry. Returns what happened. */
  telemetry(msg) {
    const receivedAt = this.now();
    this.stats.received += 1;

    if (msg.msg_type === 'reject') {
      // Untrusted frame: we keep only an audit record.
      this.stats.rejected_frames += 1;
      this.q.reject.run(msg.device_id, msg.seq, msg.reject_reason, msg.raw_b64, Date.parse(msg.gateway_rx_at), receivedAt);
      return { kind: 'reject', msg };
    }

    const measuredAt = Date.parse(msg.measured_at);
    const buffered = msg.flags?.buffered ? 1 : 0;

    // --- 1. de-duplication -------------------------------------------------
    const res = this.q.ledger.run(msg.device_id, msg.seq, msg.msg_type, measuredAt, receivedAt, buffered);
    if (res.changes === 0) {
      this.stats.duplicates_dropped += 1;
      if (this.stats.backlog) this.stats.backlog.duplicates += 1;
      return { kind: 'duplicate', msg };
    }

    // --- back-fill order check ---------------------------------------------
    if (buffered) {
      this.stats.buffered_received += 1;
      const b = this.stats.backlog;
      if (!b || receivedAt - b.last_received_at > 5 * 60000) {
        // a new backlog upload session starts
        this.stats.backlog = { count: 0, first_measured_at: msg.measured_at, last_measured_at: null, out_of_order: 0, duplicates: 0, last_received_at: receivedAt };
        this.lastBufferedTs = null;
      }
      const s = this.stats.backlog;
      if (this.lastBufferedTs !== null && measuredAt < this.lastBufferedTs) {
        s.out_of_order += 1;
        this.stats.buffered_out_of_order += 1;
      }
      this.lastBufferedTs = measuredAt;
      s.count += 1;
      s.last_measured_at = msg.measured_at;
      s.last_received_at = receivedAt;
    }

    if (msg.quality === 'rejected') this.stats.rejected_values += 1;
    this.stats.stored += 1;
    const gwRx = Date.parse(msg.gateway_rx_at);

    if (msg.msg_type === 'collar') {
      // --- 2. which cow wore this collar at measured_at? -----------------------
      const asg = this.q.assignment.get(msg.device_id, measuredAt, measuredAt);
      const cowId = asg ? asg.cow_id : msg.cow_id;
      const loc = msg.location;
      this.q.pos.run({
        cow_id: cowId, device_id: msg.device_id, seq: msg.seq, measured_at: measuredAt, gateway_rx_at: gwRx, received_at: receivedAt,
        source: loc.source, lat: loc.lat, lon: loc.lon, hdop: loc.hdop, shelter_id: loc.shelter_id,
        outside_fence: msg.flags.outside_fence ? 1 : 0, fast_mode: msg.flags.fast_mode ? 1 : 0, buffered,
        quality: msg.quality, reject_reason: msg.reject_reason,
      });
      this.q.act.run(cowId, msg.device_id, msg.seq, measuredAt, receivedAt, msg.activity.walk_min, msg.activity.lie_min, msg.activity.motion_index, msg.battery_mv);
      this.q.dev.run(msg.battery_mv, measuredAt, msg.seq, msg.device_id);
      return { kind: 'collar', cow_id: cowId, msg };
    }

    if (msg.msg_type === 'shelter') {
      const row = {
        shelter_id: msg.shelter_id, device_id: msg.device_id, seq: msg.seq, measured_at: measuredAt, gateway_rx_at: gwRx, received_at: receivedAt,
        temp_c: msg.temp_c, rh_pct: msg.rh_pct, co2_ppm: msg.co2_ppm, nh3_ppm: msg.nh3_ppm, thi: msg.thi,
        fan_on: msg.fan_on ? 1 : 0, fan_mode: msg.mode || 'auto', ble_count: msg.ble_count, buffered,
        quality: msg.quality, reject_reason: msg.reject_reason,
      };
      // Update the "current" fan state only if this is the newest reading (not an old back-filled one).
      if (msg.quality === 'ok') {
        this.q.shelterState.run(row.fan_on, row.fan_mode, msg.override_until ? Date.parse(msg.override_until) : null, msg.shelter_id, measuredAt, msg.shelter_id);
      }
      this.q.shelter.run(row);
      this.q.dev.run(null, measuredAt, msg.seq, msg.device_id);
      return { kind: 'shelter', shelter_id: msg.shelter_id, msg };
    }
    return { kind: 'unknown', msg };
  }

  /** Handle one message from topic farm/cloud/alerts (raise or clear). */
  alert(evt) {
    const receivedAt = this.now();
    if (evt.event === 'clear') {
      this.q.alertClr.run(Date.parse(evt.cleared_at), evt.alert_id);
      return { kind: 'alert_clear', alert_id: evt.alert_id };
    }
    // Alert IDs are UUIDs made at the gateway, so a re-sent alert is ignored (idempotent).
    const r = this.q.alertIns.run(evt.alert_id, evt.type, evt.severity, evt.cow_id || null, evt.shelter_id || null, evt.device_id || null,
      evt.message, evt.value ?? null, Date.parse(evt.raised_at), receivedAt, evt.buffered ? 1 : 0);
    if (r.changes === 0) {
      this.stats.duplicates_dropped += 1;
      return { kind: 'duplicate' };
    }
    return { kind: 'alert_new', alert: evt };
  }
}

module.exports = { Ingest };
