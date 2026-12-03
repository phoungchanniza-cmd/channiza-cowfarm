/**
 * gateway/rules.js — GATEWAY ROLE 4: local alert rules (edge intelligence)
 * -----------------------------------------------------------------------
 * These rules run ON THE GATEWAY, so they keep working when the internet is
 * down. Each method returns a list of ACTIONS; the caller (gateway/index.js)
 * executes them (store the alert, forward it to the cloud, send a downlink).
 * Returning actions instead of doing I/O here makes the rules easy to test.
 *
 * Rules
 *   geofence     alert after 2 consecutive GPS fixes outside the fence;
 *                cleared when the cow is inside again
 *   stale        no message for 15 min (checked by a timer every 60 s)
 *   missing      no message for 30 min  (critical)
 *   heat         THI > 72 for 5 min  -> fan ON  + alert
 *                THI < 70 for 10 min -> fan OFF + clear   (hysteresis: the gap
 *                between 70 and 72 stops the fan from switching on/off rapidly)
 *   nh3          NH3 > 25 ppm -> alert, cleared below 20 ppm
 *   low_battery  battery < 3300 mV or low-battery flag -> alert, cleared above 3400 mV
 *
 * Action shapes
 *   { type: 'raise', alert: {...} }
 *   { type: 'clear', alert_id, cleared_at, alert_type }
 *   { type: 'fan', shelter_id, on, minutes, reason }
 */
const crypto = require('crypto');
const { isoSec } = require('../shared/clock');

const MIN = 60 * 1000;
const T = {
  GEOFENCE_FIXES: 2,
  STALE_MS: 15 * MIN,
  MISSING_MS: 30 * MIN,
  THI_ON: 72,
  THI_OFF: 70,
  THI_ON_HOLD_MS: 5 * MIN,
  THI_OFF_HOLD_MS: 10 * MIN,
  NH3_ON: 25,
  NH3_OFF: 20,
  BATT_LOW_MV: 3300,
  BATT_OK_MV: 3400,
  FAN_RESEND_MS: 2 * MIN,
  MAX_OVERRIDE_MIN: 240, // manual fan override is limited to 4 hours
};

class RulesEngine {
  /**
   * @param {object} o
   * @param {string[]} o.cowIds
   * @param {number[]} o.shelterIds
   * @param {number}   o.startMs      simulated start time: "last seen" baseline for every cow
   */
  constructor({ cowIds, shelterIds, startMs }) {
    this.cows = new Map(cowIds.map((id) => [id, { lastSeen: startMs, outsideCount: 0, status: 'live', alerts: {} }]));
    this.shelters = new Map(
      shelterIds.map((id) => [id, { highSince: null, lowSince: null, fanDesired: false, overrideUntil: null, overrideOn: false, lastCmdAt: 0, alerts: {} }])
    );
    this.devices = new Map(); // device_id -> { alerts: {} }
  }

  // --- helpers ---------------------------------------------------------------
  raise(holder, type, severity, subject, message, atMs, extra = {}) {
    if (holder.alerts[type]) return []; // already open: don't repeat
    const alert = {
      event: 'raise',
      alert_id: crypto.randomUUID(),
      type, severity, message,
      raised_at: isoSec(atMs),
      ...subject, ...extra,
    };
    holder.alerts[type] = alert.alert_id;
    return [{ type: 'raise', alert }];
  }

  clear(holder, type, atMs) {
    const id = holder.alerts[type];
    if (!id) return [];
    delete holder.alerts[type];
    return [{ type: 'clear', alert_id: id, alert_type: type, cleared_at: isoSec(atMs) }];
  }

  // --- collar messages -------------------------------------------------------
  /** @param msg JSON message from the pipeline (msg_type 'collar'), @param rxMs gateway time */
  onCollar(msg, rxMs) {
    const cow = this.cows.get(msg.cow_id);
    if (!cow) return [];
    const at = Date.parse(msg.measured_at);
    const subject = { cow_id: msg.cow_id, device_id: msg.device_id };
    const actions = [];

    // Any authentic message proves the collar is alive -> clear stale/missing.
    cow.lastSeen = rxMs;
    if (cow.status !== 'live') {
      cow.status = 'live';
      actions.push(...this.clear(cow, 'missing', rxMs), ...this.clear(cow, 'stale', rxMs));
    }

    // Geofence (only trusted positions count).
    if (msg.quality === 'ok') {
      if (msg.location.source === 'gnss' && msg.flags.outside_fence) {
        cow.outsideCount += 1;
        if (cow.outsideCount >= T.GEOFENCE_FIXES) {
          actions.push(...this.raise(cow, 'geofence', 'critical', subject,
            `${msg.cow_id} is outside the fence (${cow.outsideCount} consecutive fixes)`, at,
            { lat: msg.location.lat, lon: msg.location.lon }));
        }
      } else {
        // Inside the fence, or inside a shelter (BLE).
        cow.outsideCount = 0;
        actions.push(...this.clear(cow, 'geofence', at));
      }
    }

    // Battery (per device, a collar can move to another cow).
    const dev = this.devices.get(msg.device_id) || { alerts: {} };
    this.devices.set(msg.device_id, dev);
    if (msg.battery_mv < T.BATT_LOW_MV || msg.flags.low_battery) {
      actions.push(...this.raise(dev, 'low_battery', 'warning', subject, `Collar battery low on ${msg.cow_id}: ${msg.battery_mv} mV`, at, { value: msg.battery_mv }));
    } else if (msg.battery_mv > T.BATT_OK_MV) {
      actions.push(...this.clear(dev, 'low_battery', at));
    }
    return actions;
  }

  // --- stale / missing timer ---------------------------------------------------
  /** Called every 60 s (simulated). */
  tick(nowMs) {
    const actions = [];
    for (const [cowId, cow] of this.cows) {
      const age = nowMs - cow.lastSeen;
      const subject = { cow_id: cowId };
      const mins = Math.round(age / MIN);
      if (age >= T.MISSING_MS && cow.status !== 'missing') {
        cow.status = 'missing';
        actions.push(...this.raise(cow, 'missing', 'critical', subject, `${cowId}: no data for ${mins} min — collar or cow missing`, nowMs));
      } else if (age >= T.STALE_MS && cow.status === 'live') {
        cow.status = 'stale';
        actions.push(...this.raise(cow, 'stale', 'warning', subject, `${cowId}: no data for ${mins} min (stale)`, nowMs));
      }
    }
    return actions;
  }

  // --- shelter messages: heat (THI) with hysteresis, NH3 -----------------------
  onShelter(msg) {
    const sh = this.shelters.get(msg.shelter_id);
    if (!sh || msg.quality !== 'ok') return [];
    const at = Date.parse(msg.measured_at);
    const subject = { shelter_id: msg.shelter_id, device_id: msg.device_id };
    const actions = [];

    // Track how long THI has been above 72 / below 70.
    sh.highSince = msg.thi > T.THI_ON ? sh.highSince ?? at : null;
    sh.lowSince = msg.thi < T.THI_OFF ? sh.lowSince ?? at : null;

    const overrideActive = sh.overrideUntil && at < sh.overrideUntil;
    if (sh.overrideUntil && !overrideActive) {
      sh.overrideUntil = null; // manual override expired -> back to automatic control
    }

    if (overrideActive) {
      sh.fanDesired = sh.overrideOn;
    } else if (!sh.fanDesired && sh.highSince !== null && at - sh.highSince >= T.THI_ON_HOLD_MS) {
      sh.fanDesired = true;
      actions.push({ type: 'fan', shelter_id: msg.shelter_id, on: true, minutes: 0, reason: `THI ${msg.thi} > ${T.THI_ON} for 5 min` });
      actions.push(...this.raise(sh, 'heat', 'warning', subject, `Shelter ${msg.shelter_id}: heat stress, THI ${msg.thi} — fan switched ON`, at, { value: msg.thi }));
    } else if (sh.fanDesired && sh.lowSince !== null && at - sh.lowSince >= T.THI_OFF_HOLD_MS) {
      sh.fanDesired = false;
      actions.push({ type: 'fan', shelter_id: msg.shelter_id, on: false, minutes: 0, reason: `THI ${msg.thi} < ${T.THI_OFF} for 10 min` });
      actions.push(...this.clear(sh, 'heat', at));
    }

    // The node reports its real fan state: if it differs from what we want
    // (e.g. a lost downlink), send the command again, at most every 2 min.
    if (msg.fan_on !== sh.fanDesired && !actions.some((a) => a.type === 'fan') && at - sh.lastCmdAt >= T.FAN_RESEND_MS) {
      actions.push({ type: 'fan', shelter_id: msg.shelter_id, on: sh.fanDesired, minutes: overrideActive ? Math.ceil((sh.overrideUntil - at) / MIN) : 0, reason: 'resend (node state differs)' });
    }
    if (actions.some((a) => a.type === 'fan')) sh.lastCmdAt = at;

    // Ammonia.
    if (msg.nh3_ppm > T.NH3_ON) {
      actions.push(...this.raise(sh, 'nh3', 'warning', subject, `Shelter ${msg.shelter_id}: NH3 ${msg.nh3_ppm} ppm (> ${T.NH3_ON})`, at, { value: msg.nh3_ppm }));
    } else if (msg.nh3_ppm < T.NH3_OFF) {
      actions.push(...this.clear(sh, 'nh3', at));
    }
    return actions;
  }

  /**
   * Manual fan override from the cloud (owner only, max 4 h).
   * mode 'auto' cancels the override.
   */
  setOverride(shelterId, { on, minutes, mode }, nowMs) {
    const sh = this.shelters.get(shelterId);
    if (!sh) return [];
    if (mode === 'auto') {
      sh.overrideUntil = null;
      return [];
    }
    const mins = Math.max(1, Math.min(T.MAX_OVERRIDE_MIN, Math.round(minutes || 60)));
    sh.overrideUntil = nowMs + mins * MIN;
    sh.overrideOn = !!on;
    sh.fanDesired = !!on;
    sh.lastCmdAt = nowMs;
    return [{ type: 'fan', shelter_id: shelterId, on: !!on, minutes: mins, reason: 'manual override from cloud' }];
  }

  /** Summary for the gateway console / status message. */
  snapshot(nowMs) {
    return {
      cows: [...this.cows].map(([id, c]) => ({ cow_id: id, status: c.status, last_seen_min: Math.round((nowMs - c.lastSeen) / MIN), outside_count: c.outsideCount })),
      shelters: [...this.shelters].map(([id, s]) => ({
        shelter_id: id, fan_desired: s.fanDesired,
        mode: s.overrideUntil && nowMs < s.overrideUntil ? 'manual' : 'auto',
        override_until: s.overrideUntil ? isoSec(s.overrideUntil) : null,
      })),
    };
  }

  fanMode(shelterId, nowMs) {
    const s = this.shelters.get(shelterId);
    return s && s.overrideUntil && nowMs < s.overrideUntil ? { mode: 'manual', override_until: isoSec(s.overrideUntil) } : { mode: 'auto', override_until: null };
  }
}

module.exports = { RulesEngine, THRESHOLDS: T };
