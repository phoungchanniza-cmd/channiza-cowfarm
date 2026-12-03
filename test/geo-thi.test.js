// Geofence point-in-polygon check and THI calculation.
const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../shared/geo');
const { computeTHI } = require('../shared/thi');
const { farm } = require('../shared/config');

const fence = farm.geofence.polygon;
const proj = geo.makeProjection(farm.center);

test('farm centre is inside the fence', () => {
  assert.equal(geo.pointInPolygon(farm.center.lat, farm.center.lon, fence), true);
});

test('points outside the fence are detected', () => {
  const east = proj.toLatLon(300, 0); // 50 m beyond the east fence
  const north = proj.toLatLon(0, 300);
  assert.equal(geo.pointInPolygon(east.lat, east.lon, fence), false);
  assert.equal(geo.pointInPolygon(north.lat, north.lon, fence), false);
});

test('the cut-off north-east corner of the paddock is outside', () => {
  const corner = proj.toLatLon(240, 240); // inside the bounding box but beyond the diagonal edge
  assert.equal(geo.pointInPolygon(corner.lat, corner.lon, fence), false);
  const justInside = proj.toLatLon(240, 140);
  assert.equal(geo.pointInPolygon(justInside.lat, justInside.lon, fence), true);
});

test('simple square polygon', () => {
  const sq = [[0, 0], [0, 1], [1, 1], [1, 0]];
  assert.equal(geo.pointInPolygon(0.5, 0.5, sq), true);
  assert.equal(geo.pointInPolygon(1.5, 0.5, sq), false);
  assert.equal(geo.pointInPolygon(-0.1, 0.5, sq), false);
});

test('distance to the fence edge (fast-mode trigger)', () => {
  const p = proj.toLatLon(235, 0); // 15 m from the east fence
  const d = geo.distanceToEdgeM(p.lat, p.lon, fence, proj);
  assert.ok(Math.abs(d - 15) < 0.5, `expected ~15 m, got ${d}`);
});

test('THI formula: (1.8T+32) - (0.55 - 0.0055 RH)(1.8T - 26)', () => {
  // T = 30 °C, RH = 70 %: 86 - (0.165)(28) = 81.38
  assert.equal(computeTHI(30, 70), 81.4);
  // T = 25, RH = 50: 77 - (0.275)(19) = 71.775
  assert.equal(computeTHI(25, 50), 71.8);
  // T = 20, RH = 60: 68 - (0.22)(10) = 65.8
  assert.equal(computeTHI(20, 60), 65.8);
});
