/**
 * simulator/cow-model.js
 * ----------------------
 * A simple behavioural model of one cow, used both by the live simulator and
 * by the history seeder (so the 7 days of back-history look like the live data).
 *
 * The cow lives in a flat x/y world (metres from the farm centre) and has a
 * behaviour state:
 *
 *   graze          slow random walk, 0.05–0.25 m/s, heading changes a little each step
 *   walk           purposeful walking, 0.5–1.0 m/s for 3–10 minutes
 *   lie            lying down (resting / ruminating), 20–60 minutes
 *   goto_shelter   walking to its home shelter
 *   in_shelter     inside a shelter (collar hears the shelter's BLE beacon)
 *   escape         (demo only) walking out through the fence
 *
 * A daily schedule decides whether the cow wants to be in a shelter:
 * at night (≈18:30–06:30 local time) and, for "shade-seeking" cows, around
 * midday. The maximum speed is capped at 1.5 m/s.
 */
const { farm } = require('../shared/config');
const geo = require('../shared/geo');

const proj = geo.makeProjection(farm.center);
const TZ = farm.timezone_offset_hours;
const MAX_SPEED = 1.5; // m/s

// Pre-project fence and shelters into x/y metres once.
const toXYPoly = (poly) => poly.map(([lat, lon]) => proj.toXY(lat, lon));
const FENCE = toXYPoly(farm.geofence.polygon);
const SHELTERS = farm.shelters.map((s) => {
  const xy = toXYPoly(s.polygon);
  const cx = xy.reduce((a, p) => a + p.x, 0) / xy.length;
  const cy = xy.reduce((a, p) => a + p.y, 0) / xy.length;
  const xs = xy.map((p) => p.x), ys = xy.map((p) => p.y);
  return { id: s.id, xy, cx, cy, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
});

/** Point-in-polygon on x/y points (same ray-casting idea as shared/geo.js). */
function inPolyXY(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function distToEdgeXY(x, y, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) best = Math.min(best, geo.distPointSegment({ x, y }, poly[j], poly[i]));
  return best;
}
const insideFence = (x, y) => inPolyXY(x, y, FENCE);
const shelterAt = (x, y) => SHELTERS.find((s) => inPolyXY(x, y, s.xy)) || null;

/** Small deterministic random generator (mulberry32) so the seeder is repeatable. */
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Local hour of day (0–24, fractional) for a simulated epoch-ms time. */
const localHour = (tMs) => (((tMs / 3600000 + TZ) % 24) + 24) % 24;

/** A random point well inside the paddock and outside the shelters. */
function randomPasturePoint(rng) {
  for (;;) {
    const x = -220 + rng() * 440, y = -220 + rng() * 420;
    if (insideFence(x, y) && distToEdgeXY(x, y, FENCE) > 25 && !shelterAt(x, y)) return { x, y };
  }
}

class CowModel {
  constructor({ cowId, homeShelterId, rng, x, y, state, batteryMv, drainPerMsg }) {
    this.cowId = cowId;
    this.homeShelterId = homeShelterId;
    this.rng = rng;
    const p = x === undefined ? randomPasturePoint(rng) : { x, y };
    this.x = p.x;
    this.y = p.y;
    this.state = state || 'graze';
    this.stateUntil = 0;
    this.heading = rng() * Math.PI * 2;
    this.speed = 0.1;
    // Personality: some cows seek shade at midday; each cow keeps a slightly
    // different timetable so they don't all move at exactly the same moment.
    this.shadeSeeker = rng() < 0.5;
    this.scheduleOffsetH = (rng() - 0.5) * 1.2;
    this.batteryMv = batteryMv ?? 3700 + rng() * 400;
    this.drainPerMsg = drainPerMsg ?? 0.05; // mV per transmitted message
    this.escapeTarget = null; // demo: set to {x, y} outside the fence
    this.returnTarget = null; // demo: walk back inside
    this.resetActivity();
  }

  resetActivity() {
    this.acc = { walkS: 0, lieS: 0, motionSum: 0, totalS: 0 };
  }

  /** Should the cow be inside a shelter at this time of day? */
  wantsShelter(tMs) {
    const h = (localHour(tMs) + this.scheduleOffsetH + 24) % 24;
    if (h >= 18.5 || h < 6.5) return true; // night
    if (this.shadeSeeker && h >= 11.5 && h < 13.5) return true; // midday shade
    return false;
  }

  /** Advance the model by dtS seconds of simulated time. */
  step(dtS, tMs) {
    const rng = this.rng;
    let moveSpeed = 0;
    let target = null;
    let ignoreFence = false;

    if (this.escapeTarget) {
      // Demo scenario: walk straight out through the fence, then graze there.
      target = this.escapeTarget;
      ignoreFence = true;
      if (this.state === 'in_shelter') this.state = 'walk';
    } else if (this.returnTarget) {
      target = this.returnTarget;
      ignoreFence = true;
    } else if (this.wantsShelter(tMs)) {
      if (this.state !== 'in_shelter') {
        const s = SHELTERS.find((sh) => sh.id === this.homeShelterId);
        target = { x: s.cx, y: s.cy };
        this.state = 'goto_shelter';
      }
    } else if (this.state === 'in_shelter' || this.state === 'goto_shelter') {
      // Time to go out: pick a pasture spot and walk there.
      this.state = 'walk';
      this.walkTarget = randomPasturePoint(rng);
      this.stateUntil = tMs + 15 * 60000;
    }

    if (target) {
      // Walk towards the target.
      const dx = target.x - this.x, dy = target.y - this.y;
      const dist = Math.hypot(dx, dy);
      this.heading = Math.atan2(dy, dx);
      moveSpeed = dist < 3 ? 0.05 : 0.8 + rng() * 0.4;
      if (this.escapeTarget && dist < 5) moveSpeed = 0.1 * rng(); // grazing outside
      if (this.returnTarget && dist < 5) this.returnTarget = null; // back home
    } else if (this.state === 'in_shelter') {
      // Mostly lying in the shelter, sometimes shuffling around.
      if (tMs >= this.stateUntil) {
        this.lying = rng() < 0.75;
        this.stateUntil = tMs + (10 + rng() * 40) * 60000;
      }
      moveSpeed = this.lying ? 0 : 0.05 * rng();
      this.heading += (rng() - 0.5) * 1.5;
    } else {
      // Normal pasture behaviour: switch between graze / walk / lie.
      if (tMs >= this.stateUntil) {
        const r = rng();
        if (r < 0.55) { this.state = 'graze'; this.stateUntil = tMs + (5 + rng() * 20) * 60000; }
        else if (r < 0.8) { this.state = 'walk'; this.walkTarget = null; this.stateUntil = tMs + (3 + rng() * 7) * 60000; this.heading += (rng() - 0.5) * 2; }
        else { this.state = 'lie'; this.stateUntil = tMs + (20 + rng() * 40) * 60000; }
      }
      if (this.state === 'graze') { moveSpeed = 0.05 + rng() * 0.2; this.heading += (rng() - 0.5) * 0.7; }
      else if (this.state === 'walk') {
        if (this.walkTarget) {
          const dx = this.walkTarget.x - this.x, dy = this.walkTarget.y - this.y;
          if (Math.hypot(dx, dy) < 5) { this.walkTarget = null; this.state = 'graze'; }
          else this.heading = Math.atan2(dy, dx);
        }
        moveSpeed = 0.5 + rng() * 0.5; // unhurried walking between grazing spots
        this.heading += (rng() - 0.5) * 0.3;
      } else moveSpeed = 0; // lie
    }

    moveSpeed = Math.min(moveSpeed, MAX_SPEED);
    let nx = this.x + Math.cos(this.heading) * moveSpeed * dtS;
    let ny = this.y + Math.sin(this.heading) * moveSpeed * dtS;

    // Fence: a normal cow turns away from the fence instead of crossing it.
    if (!ignoreFence && (!insideFence(nx, ny) || distToEdgeXY(nx, ny, FENCE) < 3)) {
      this.heading = Math.atan2(-this.y, -this.x) + (rng() - 0.5) * 1.2; // face roughly to the centre
      nx = this.x; ny = this.y; moveSpeed = 0;
    }

    // Entering the home shelter.
    const sh = shelterAt(nx, ny);
    if (this.state === 'goto_shelter' && sh && sh.id === this.homeShelterId) {
      this.state = 'in_shelter';
      this.stateUntil = 0;
      // Pick a resting place inside the shelter.
      nx = sh.minX + 3 + rng() * (sh.maxX - sh.minX - 6);
      ny = sh.minY + 3 + rng() * (sh.maxY - sh.minY - 6);
    }
    if (this.state === 'in_shelter') {
      const s = SHELTERS.find((x) => x.id === this.homeShelterId);
      nx = Math.max(s.minX + 1, Math.min(s.maxX - 1, nx));
      ny = Math.max(s.minY + 1, Math.min(s.maxY - 1, ny));
    }
    this.x = nx;
    this.y = ny;
    this.speed = moveSpeed;

    // Activity accounting, like an accelerometer would classify it.
    const isLying = (this.state === 'lie') || (this.state === 'in_shelter' && this.lying);
    if (moveSpeed >= 0.4) this.acc.walkS += dtS;
    else if (isLying) this.acc.lieS += dtS;
    const motion = isLying ? 8 + rng() * 10 : 40 + moveSpeed * 120 + rng() * 25; // grazing head movement ≈ 40
    this.acc.motionSum += motion * dtS;
    this.acc.totalS += dtS;
  }

  /** Activity since the last call (minutes walking / lying + motion index), then reset. */
  collectActivity() {
    const a = this.acc;
    const total = Math.max(1, Math.round(a.totalS / 60));
    const walkMin = Math.min(total, Math.round(a.walkS / 60));
    const lieMin = Math.min(total - walkMin, Math.round(a.lieS / 60));
    const motionIndex = Math.min(255, Math.round(a.totalS ? a.motionSum / a.totalS : 0));
    this.resetActivity();
    return { walkMin, lieMin, motionIndex };
  }

  /** Where the collar thinks it is: shelter (BLE) or outdoors (GNSS). */
  location() {
    if (this.state === 'in_shelter') return { shelterId: this.homeShelterId, x: this.x, y: this.y };
    const sh = shelterAt(this.x, this.y);
    // Walking through another shelter also counts as "heard the BLE beacon".
    if (sh) return { shelterId: sh.id, x: this.x, y: this.y };
    return { shelterId: 0, x: this.x, y: this.y };
  }

  /** Is the cow near (within 20 m) or outside the fence? -> collar fast mode. */
  nearFence() {
    return !insideFence(this.x, this.y) || distToEdgeXY(this.x, this.y, FENCE) < 20;
  }

  outsideFence() {
    return !insideFence(this.x, this.y);
  }

  /** Demo helper: walk ~60 m out through the nearest point of the east fence. */
  startEscape() {
    this.returnTarget = null;
    this.escapeTarget = { x: 310, y: Math.max(-200, Math.min(100, this.y)) };
  }

  /** Demo helper: walk back into the paddock. */
  startReturn() {
    this.escapeTarget = null;
    this.returnTarget = { x: 180, y: Math.max(-200, Math.min(100, this.y)) };
    this.state = 'walk';
    this.stateUntil = 0;
  }

  /** Serialisable state, used to hand over from the history seeder to the live simulator. */
  snapshot() {
    return { cowId: this.cowId, x: this.x, y: this.y, state: this.state === 'in_shelter' ? 'in_shelter' : 'graze', batteryMv: this.batteryMv };
  }
}

module.exports = { CowModel, makeRng, proj, SHELTERS, FENCE, insideFence, shelterAt, localHour, randomPasturePoint };
