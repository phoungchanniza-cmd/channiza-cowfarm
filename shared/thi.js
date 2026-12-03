/**
 * shared/thi.js
 * -------------
 * Temperature-Humidity Index for dairy cattle (NRC 1971 formula):
 *
 *   THI = (1.8·T + 32) − (0.55 − 0.0055·RH) · (1.8·T − 26)
 *
 * T in °C, RH in %. Rough interpretation:
 *   < 68 comfortable, 68–72 mild stress begins, > 72 heat stress, > 80 severe.
 */
function computeTHI(tempC, rhPct) {
  const thi = 1.8 * tempC + 32 - (0.55 - 0.0055 * rhPct) * (1.8 * tempC - 26);
  return Math.round(thi * 10) / 10; // one decimal is enough for display and rules
}

module.exports = { computeTHI };
