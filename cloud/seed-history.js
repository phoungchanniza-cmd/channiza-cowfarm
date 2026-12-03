/**
 * cloud/seed-history.js — back-history for a nicer demo
 * ----------------------------------------------------
 * When the system starts with an empty database, the dashboard would have no
 * "last 7 days" activity and no 24-hour shelter charts. This seeder runs the
 * SAME cow and shelter models as the live simulator for the 7 simulated days
 * before the start time and writes the results straight into the cloud
 * database (as if it were an archive import).
 *
 * It also leaves a deliberate 70-minute gap in shelter B's readings
 * (yesterday) so you can see the charts break the line across missing data.
 *
 * Its final cow positions are saved to data/seed-state.json so the live
 * simulator continues exactly where the history ends.
 */
const { devices } = require('../shared/config');
const { CowModel, makeRng, proj } = require('../simulator/cow-model');
const { ShelterModel } = require('../simulator/shelter-model');
const { computeTHI } = require('../shared/thi');

const DAY = 24 * 3600 * 1000;

function seedHistory(db, { simOrigin, days = 7 }) {
  const start = simOrigin - days * DAY;
  const STEP_S = 30;
  const rng = makeRng(20261203);
  const cows = devices.collars.map((c, i) => ({
    dev: c,
    model: new CowModel({ cowId: c.cow_id, homeShelterId: c.home_shelter_id, rng: makeRng(1000 + i), batteryMv: 3950 - i * 8 }),
    nextTx: start + Math.floor(rng() * 300) * 1000,
  }));
  const shelters = devices.shelter_nodes.map((s) => ({ dev: s, model: new ShelterModel({ id: s.shelter_id, rng: makeRng(500 + s.shelter_id) }), nextTx: start }));
  const shelterFrom = simOrigin - DAY; // shelter readings: last 24 h, every 60 s
  const gapFrom = simOrigin - 20 * 3600 * 1000, gapTo = gapFrom + 70 * 60000; // sensor outage on shelter 2

  const insPos = db.prepare(`INSERT INTO cow_positions (cow_id, device_id, measured_at, gateway_rx_at, received_at, source, lat, lon, hdop, shelter_id, outside_fence, quality)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ok')`);
  const insAct = db.prepare(`INSERT INTO cow_activity (cow_id, device_id, measured_at, received_at, walk_min, lie_min, motion_index, battery_mv) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const insSh = db.prepare(`INSERT INTO shelter_readings (shelter_id, device_id, measured_at, gateway_rx_at, received_at, temp_c, rh_pct, co2_ppm, nh3_ppm, thi, fan_on, fan_mode, ble_count, quality)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'auto', ?, 'ok')`);

  const run = db.transaction(() => {
    for (let t = start; t < simOrigin; t += STEP_S * 1000) {
      const inside = { 1: 0, 2: 0, 3: 0 };
      for (const c of cows) {
        c.model.step(STEP_S, t);
        const loc = c.model.location();
        if (loc.shelterId) inside[loc.shelterId] += 1;
        if (t >= c.nextTx) {
          const delay = 1500 + Math.floor(rng() * 1500);
          const act = c.model.collectActivity();
          c.model.batteryMv -= 0.05;
          if (loc.shelterId) insPos.run(c.dev.cow_id, c.dev.dev_eui, t, t + delay - 400, t + delay, 'ble', null, null, null, loc.shelterId);
          else {
            const ll = proj.toLatLon(loc.x + (rng() - 0.5) * 6, loc.y + (rng() - 0.5) * 6);
            insPos.run(c.dev.cow_id, c.dev.dev_eui, t, t + delay - 400, t + delay, 'gnss', +ll.lat.toFixed(7), +ll.lon.toFixed(7), +(0.7 + rng() * 1.3).toFixed(1), null);
          }
          insAct.run(c.dev.cow_id, c.dev.dev_eui, t, t + delay, act.walkMin, act.lieMin, act.motionIndex, Math.round(c.model.batteryMv));
          c.nextTx = t + 300000;
        }
      }
      if (t >= shelterFrom - 2 * 3600 * 1000) {
        for (const s of shelters) {
          s.model.step(STEP_S, t, inside[s.dev.shelter_id]);
          if (t >= shelterFrom && t >= s.nextTx) {
            s.nextTx = t + 60000;
            if (s.dev.shelter_id === 2 && t >= gapFrom && t < gapTo) continue; // simulated sensor outage
            const r = s.model.reading();
            insSh.run(s.dev.shelter_id, s.dev.dev_eui, t, t + 1200, t + 2000, +r.tempC.toFixed(2), +r.rhPct.toFixed(1), Math.round(r.co2Ppm),
              +r.nh3Ppm.toFixed(2), computeTHI(r.tempC, r.rhPct), r.bleCount);
          }
        }
      }
    }
    // Update device batteries to the final seeded value.
    const upd = db.prepare('UPDATE devices SET battery_mv = ?, last_seen_at = ? WHERE dev_eui = ?');
    for (const c of cows) upd.run(Math.round(c.model.batteryMv), simOrigin, c.dev.dev_eui);
  });
  run();
  return { cows: cows.map((c) => c.model.snapshot()) };
}

module.exports = { seedHistory };
