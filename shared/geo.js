/**
 * shared/geo.js
 * -------------
 * Small geometry helpers. The farm is only ~500 m across, so we use a flat
 * local projection ("equirectangular" around the farm centre): latitude and
 * longitude are converted to metres east (x) and north (y) of the centre.
 * Over 500 m the error of this approximation is a few centimetres.
 *
 * Polygons in config/farm.json are arrays of [lat, lon] pairs.
 */
const M_PER_DEG_LAT = 110640; // metres per degree of latitude near 14° N
const M_PER_DEG_LON = 108035; // metres per degree of longitude near 14° N

function makeProjection(center) {
  return {
    /** [lat, lon] -> {x, y} metres from the centre */
    toXY(lat, lon) {
      return { x: (lon - center.lon) * M_PER_DEG_LON, y: (lat - center.lat) * M_PER_DEG_LAT };
    },
    /** {x, y} metres -> {lat, lon} */
    toLatLon(x, y) {
      return { lat: center.lat + y / M_PER_DEG_LAT, lon: center.lon + x / M_PER_DEG_LON };
    },
  };
}

/**
 * Ray-casting point-in-polygon test.
 * Shoots a ray from the point to the right and counts how many polygon edges
 * it crosses: an odd number means the point is inside.
 * Works with any coordinate pair as long as point and polygon use the same
 * order; here we use [lat, lon] (y = lat, x = lon).
 */
function pointInPolygon(lat, lon, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    const crosses = (yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

/** Distance in metres between two lat/lon points (haversine). */
function distanceM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Shortest distance (metres) from a point to the polygon boundary. */
function distanceToEdgeM(lat, lon, polygon, proj) {
  const p = proj.toXY(lat, lon);
  let best = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = proj.toXY(polygon[j][0], polygon[j][1]);
    const b = proj.toXY(polygon[i][0], polygon[i][1]);
    best = Math.min(best, distPointSegment(p, a, b));
  }
  return best;
}

function distPointSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Centroid (simple vertex average) of a [lat, lon] polygon. */
function centroid(polygon) {
  const n = polygon.length;
  return {
    lat: polygon.reduce((s, p) => s + p[0], 0) / n,
    lon: polygon.reduce((s, p) => s + p[1], 0) / n,
  };
}

module.exports = { makeProjection, pointInPolygon, distanceM, distanceToEdgeM, centroid, distPointSegment };
