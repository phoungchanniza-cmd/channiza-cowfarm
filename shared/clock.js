/**
 * shared/clock.js
 * ---------------
 * Simulated clock with a time-acceleration factor.
 *
 *   simNow = SIM_ORIGIN + (realNow - REAL_ORIGIN) * SPEED
 *
 * With SPEED = 60, one real second is one simulated minute, so a collar that
 * reports "every 5 minutes" sends a packet every 5 real seconds.
 *
 * The launcher (start.js) decides REAL_ORIGIN and SIM_ORIGIN once and passes
 * them to every child process through environment variables, so the
 * simulator, gateway and cloud all share exactly the same simulated time.
 * All times are Unix epoch milliseconds.
 */
const speed = Number(process.env.TIME_SPEED || 60);
const realOrigin = Number(process.env.CLOCK_REAL_ORIGIN || Date.now());
const simOrigin = Number(process.env.CLOCK_SIM_ORIGIN || realOrigin);

/** Current simulated time in epoch ms. */
function now() {
  return Math.round(simOrigin + (Date.now() - realOrigin) * speed);
}

/** Convert a simulated duration (ms) to a real duration (ms). */
function toReal(simMs) {
  return simMs / speed;
}

/** setInterval that fires every `simMs` of *simulated* time. */
function everySim(simMs, fn) {
  return setInterval(fn, Math.max(10, toReal(simMs)));
}

/** setTimeout that fires after `simMs` of *simulated* time. */
function afterSim(simMs, fn) {
  return setTimeout(fn, Math.max(0, toReal(simMs)));
}

/** ISO-8601 string without milliseconds, e.g. 2026-12-03T08:05:00Z */
function isoSec(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** ISO-8601 string with milliseconds, e.g. 2026-12-03T08:05:02.314Z */
function isoMs(ms) {
  return new Date(ms).toISOString();
}

module.exports = { now, toReal, everySim, afterSim, isoSec, isoMs, speed, realOrigin, simOrigin };
