/**
 * cloud/api.js — REST API used by the web dashboard
 * -------------------------------------------------
 *   POST /api/login, /api/logout          GET /api/me
 *   GET  /api/config                      farm name, fence, shelters
 *   GET  /api/clock                       simulated "now" (all ages are computed against it)
 *   GET  /api/cows                        latest position, age, status per cow
 *   GET  /api/cows/:id                    detail (both measured_at and received_at)
 *   GET  /api/cows/:id/history?from=&to=  positions (trail)
 *   GET  /api/cows/:id/activity?days=7    daily walking / lying minutes
 *   GET  /api/shelters                    latest conditions + fan + cow count
 *   GET  /api/shelters/:id/history?from=&to=
 *   POST /api/shelters/:id/fan            manual override (owner only, max 4 h)
 *   GET  /api/alerts?status=open|all      POST /api/alerts/:id/ack (owner, worker)
 *   GET  /api/gateway                     gateway online/offline, buffer, rejected frames
 *   POST /api/sim/internet                simulate internet down / up (owner only)
 *   GET  /api/stats                       ingest statistics (duplicates, back-fill order)
 */
const express = require('express');
const { farm } = require('../shared/config');
const { isoSec, isoMs } = require('../shared/clock');

const MIN = 60000;
const TZ_MS = farm.timezone_offset_hours * 3600 * 1000;

/** live < 10 min, ageing 10–15 min, stale 15–30 min, missing > 30 min (by measured_at). */
function cowStatus(ageMin) {
  if (ageMin < 10) return 'live';
  if (ageMin < 15) return 'ageing';
  if (ageMin < 30) return 'stale';
  return 'missing';
}

/** Accept epoch ms or an ISO string from the query string. */
function parseTime(v, fallback) {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : Date.parse(v) || fallback;
}

const iso = (ms) => (ms == null ? null : isoSec(ms));

function makeApi({ db, auth, now, ingest, gateway }) {
  const r = express.Router();
  const anyUser = auth.requireRole();
  const ownerOrWorker = auth.requireRole('owner', 'worker');
  const ownerOnly = auth.requireRole('owner');

  // --- auth ------------------------------------------------------------------
  r.post('/login', auth.login);
  r.post('/logout', auth.logout);
  r.get('/me', anyUser, (req, res) => res.json(req.user));

  r.get('/clock', (req, res) => res.json({ sim_now: now(), speed: Number(process.env.TIME_SPEED || 60) }));

  r.get('/config', anyUser, (req, res) => {
    res.json({
      farm_name: farm.farm_name, center: farm.center, timezone_offset_hours: farm.timezone_offset_hours,
      geofence: db.prepare('SELECT id, name, kind, polygon_json FROM geofences').all().map((g) => ({ ...g, polygon: JSON.parse(g.polygon_json) })),
      shelters: db.prepare('SELECT id, name, polygon_json FROM shelters').all().map((s) => ({ id: s.id, name: s.name, polygon: JSON.parse(s.polygon_json) })),
    });
  });

  // --- cows --------------------------------------------------------------------
  const qCows = db.prepare(`SELECT c.id, c.name, c.breed, c.home_shelter_id, d.dev_eui, d.battery_mv
                            FROM cows c JOIN device_assignments a ON a.cow_id = c.id AND a.valid_to IS NULL
                            JOIN devices d ON d.dev_eui = a.dev_eui ORDER BY c.id`);
  const qLatest = db.prepare(`SELECT * FROM cow_positions WHERE cow_id = ? AND quality = 'ok' ORDER BY measured_at DESC LIMIT 1`);
  const qLatestGnss = db.prepare(`SELECT lat, lon, measured_at FROM cow_positions WHERE cow_id = ? AND quality = 'ok' AND source = 'gnss' ORDER BY measured_at DESC LIMIT 1`);
  const qCowAlerts = db.prepare(`SELECT type FROM alerts WHERE cow_id = ? AND cleared_at IS NULL`);

  function cowSummaries() {
    const t = now();
    return qCows.all().map((c) => {
      const p = qLatest.get(c.id);
      const ageMin = p ? (t - p.measured_at) / MIN : Infinity;
      const g = p && p.source === 'ble' ? qLatestGnss.get(c.id) : null;
      const openTypes = qCowAlerts.all(c.id).map((a) => a.type);
      return {
        cow_id: c.id, name: c.name, breed: c.breed, device_id: c.dev_eui, battery_mv: c.battery_mv,
        measured_at: iso(p?.measured_at), received_at: p ? isoMs(p.received_at) : null,
        age_min: Number.isFinite(ageMin) ? Math.round(ageMin * 10) / 10 : null,
        status: cowStatus(ageMin),
        source: p?.source || null, lat: p?.lat ?? null, lon: p?.lon ?? null, hdop: p?.hdop ?? null,
        shelter_id: p?.shelter_id ?? null,
        last_gnss: g ? { lat: g.lat, lon: g.lon, measured_at: iso(g.measured_at) } : null,
        outside_fence: !!p?.outside_fence,
        buffered: !!p?.buffered,
        open_alerts: openTypes,
      };
    });
  }

  r.get('/cows', anyUser, (req, res) => res.json({ sim_now: now(), cows: cowSummaries() }));

  r.get('/cows/:id', anyUser, (req, res) => {
    const c = cowSummaries().find((x) => x.cow_id === req.params.id);
    if (!c) return res.status(404).json({ error: 'No such cow' });
    const act = db.prepare('SELECT * FROM cow_activity WHERE cow_id = ? ORDER BY measured_at DESC LIMIT 1').get(c.cow_id);
    const p = qLatest.get(c.cow_id);
    res.json({
      ...c,
      gateway_rx_at: p?.gateway_rx_at ? isoMs(p.gateway_rx_at) : null,
      seq: p?.seq ?? null,
      last_activity: act ? { measured_at: iso(act.measured_at), walk_min: act.walk_min, lie_min: act.lie_min, motion_index: act.motion_index } : null,
      assignment: db.prepare('SELECT dev_eui, valid_from, valid_to FROM device_assignments WHERE cow_id = ? ORDER BY valid_from').all(c.cow_id)
        .map((a) => ({ dev_eui: a.dev_eui, valid_from: iso(a.valid_from), valid_to: iso(a.valid_to) })),
    });
  });

  r.get('/cows/:id/history', anyUser, (req, res) => {
    const to = parseTime(req.query.to, now());
    const from = parseTime(req.query.from, to - 24 * 3600 * 1000);
    const rows = db.prepare(`SELECT measured_at, received_at, source, lat, lon, hdop, shelter_id, outside_fence, buffered, quality, reject_reason, seq
                             FROM cow_positions WHERE cow_id = ? AND measured_at BETWEEN ? AND ? ORDER BY measured_at LIMIT 5000`)
      .all(req.params.id, from, to);
    res.json({
      cow_id: req.params.id, from: iso(from), to: iso(to),
      positions: rows.map((p) => ({ ...p, measured_at: iso(p.measured_at), received_at: isoMs(p.received_at), outside_fence: !!p.outside_fence, buffered: !!p.buffered })),
    });
  });

  r.get('/cows/:id/activity', anyUser, (req, res) => {
    const days = Math.min(31, Math.max(1, Number(req.query.days) || 7));
    // Start of the local day, (days-1) days ago.
    const t = now();
    const localMidnight = Math.floor((t + TZ_MS) / 86400000) * 86400000 - TZ_MS;
    const from = localMidnight - (days - 1) * 86400000;
    const rows = db.prepare(`SELECT date((measured_at + ?) / 1000, 'unixepoch') AS day,
                                    SUM(walk_min) AS walk_min, SUM(lie_min) AS lie_min, ROUND(AVG(motion_index)) AS motion_index, COUNT(*) AS samples
                             FROM cow_activity WHERE cow_id = ? AND measured_at >= ? GROUP BY day ORDER BY day`)
      .all(TZ_MS, req.params.id, from);
    res.json({ cow_id: req.params.id, days: rows });
  });

  // --- shelters ------------------------------------------------------------------
  const qShelterLatest = db.prepare(`SELECT * FROM shelter_readings WHERE shelter_id = ? AND quality = 'ok' ORDER BY measured_at DESC LIMIT 1`);
  r.get('/shelters', anyUser, (req, res) => {
    const t = now();
    const cows = cowSummaries();
    const shelters = db.prepare('SELECT * FROM shelters ORDER BY id').all().map((s) => {
      const x = qShelterLatest.get(s.id);
      const inside = cows.filter((c) => c.source === 'ble' && c.shelter_id === s.id && (c.status === 'live' || c.status === 'ageing'));
      const overrideActive = s.fan_mode === 'manual' && s.override_until && s.override_until > t;
      return {
        id: s.id, name: s.name,
        fan_on: !!s.fan_on, fan_mode: overrideActive ? 'manual' : 'auto', override_until: overrideActive ? iso(s.override_until) : null,
        cow_count: inside.length, cows: inside.map((c) => c.cow_id),
        latest: x ? {
          measured_at: iso(x.measured_at), received_at: isoMs(x.received_at), age_min: Math.round((t - x.measured_at) / MIN),
          temp_c: x.temp_c, rh_pct: x.rh_pct, thi: x.thi, co2_ppm: x.co2_ppm, nh3_ppm: x.nh3_ppm, fan_on: !!x.fan_on, buffered: !!x.buffered,
        } : null,
      };
    });
    res.json({ sim_now: t, shelters });
  });

  r.get('/shelters/:id/history', anyUser, (req, res) => {
    const to = parseTime(req.query.to, now());
    const from = parseTime(req.query.from, to - 24 * 3600 * 1000);
    const rows = db.prepare(`SELECT measured_at, received_at, temp_c, rh_pct, thi, co2_ppm, nh3_ppm, fan_on, buffered, quality, reject_reason
                             FROM shelter_readings WHERE shelter_id = ? AND measured_at BETWEEN ? AND ? ORDER BY measured_at`)
      .all(Number(req.params.id), from, to);
    res.json({ shelter_id: Number(req.params.id), interval_s: 60, from: iso(from), to: iso(to), readings: rows.map((x) => ({ ...x, buffered: !!x.buffered, fan_on: !!x.fan_on })) });
  });

  r.post('/shelters/:id/fan', ownerOnly, (req, res) => {
    const id = Number(req.params.id);
    const { on, minutes, mode } = req.body || {};
    if (![1, 2, 3].includes(id)) return res.status(404).json({ error: 'No such shelter' });
    if (mode !== 'auto') {
      const m = Number(minutes);
      if (typeof on !== 'boolean' || !Number.isInteger(m) || m < 1 || m > 240) {
        return res.status(400).json({ error: 'Body must be {"on": true|false, "minutes": 1..240} or {"mode": "auto"}' });
      }
    }
    if (!gateway.isOnline()) return res.status(503).json({ error: 'Gateway is offline — command cannot be delivered now' });
    const cmd = mode === 'auto' ? { cmd: 'fan', shelter_id: id, mode: 'auto' } : { cmd: 'fan', shelter_id: id, on, minutes: Number(minutes), mode: 'manual' };
    gateway.sendCommand({ ...cmd, requested_by: req.user.username });
    db.prepare('INSERT INTO fan_commands (shelter_id, action, minutes, requested_by, requested_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, mode === 'auto' ? 'auto' : on ? 'on' : 'off', mode === 'auto' ? 0 : Number(minutes), req.user.username, now());
    if (mode !== 'auto') {
      db.prepare("UPDATE shelters SET fan_mode = 'manual', override_until = ?, fan_on = ? WHERE id = ?").run(now() + Number(minutes) * MIN, on ? 1 : 0, id);
    } else {
      db.prepare("UPDATE shelters SET fan_mode = 'auto', override_until = NULL WHERE id = ?").run(id);
    }
    res.json({ ok: true, sent: cmd });
  });

  // --- alerts ----------------------------------------------------------------------
  const alertJson = (a) => ({
    ...a, raised_at: iso(a.raised_at), received_at: isoMs(a.received_at), acknowledged_at: iso(a.acknowledged_at),
    cleared_at: iso(a.cleared_at), buffered: !!a.buffered,
  });
  r.get('/alerts', anyUser, (req, res) => {
    const all = req.query.status === 'all';
    const rows = db.prepare(`SELECT * FROM alerts ${all ? '' : 'WHERE acknowledged_at IS NULL'} ORDER BY raised_at DESC LIMIT 200`).all();
    res.json({ alerts: rows.map(alertJson) });
  });
  r.post('/alerts/:id/ack', ownerOrWorker, (req, res) => {
    const info = db.prepare('UPDATE alerts SET acknowledged_by = ?, acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL')
      .run(req.user.username, now(), req.params.id);
    if (!info.changes) return res.status(404).json({ error: 'Alert not found or already acknowledged' });
    res.json(alertJson(db.prepare('SELECT * FROM alerts WHERE id = ?').get(req.params.id)));
  });

  // --- gateway / simulation -----------------------------------------------------------
  r.get('/gateway', anyUser, (req, res) => {
    res.json({
      ...gateway.status(),
      rejected_frames: db.prepare('SELECT device_id, seq, reason, gateway_rx_at FROM rejected_messages ORDER BY id DESC LIMIT 10').all()
        .map((x) => ({ ...x, gateway_rx_at: iso(x.gateway_rx_at) })),
      rejected_values: db.prepare(`SELECT 'cow' AS kind, cow_id AS subject, seq, reject_reason AS reason, measured_at FROM cow_positions WHERE quality = 'rejected'
                                   UNION ALL SELECT 'shelter', 'Shelter ' || shelter_id, seq, reject_reason, measured_at FROM shelter_readings WHERE quality = 'rejected'
                                   ORDER BY measured_at DESC LIMIT 10`).all().map((x) => ({ ...x, measured_at: iso(x.measured_at) })),
      ingest: ingest.stats,
    });
  });
  r.get('/stats', anyUser, (req, res) => res.json(ingest.stats));
  r.post('/sim/internet', ownerOnly, async (req, res) => {
    try {
      res.json(await gateway.setInternet(req.body?.up));
    } catch (e) {
      res.status(502).json({ error: `Gateway console not reachable: ${e.message}` });
    }
  });

  return r;
}

module.exports = { makeApi, cowStatus };
