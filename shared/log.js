/**
 * shared/log.js
 * -------------
 * Tiny logger that prefixes each line with the *simulated* time, so the
 * console output of all three processes can be read as one timeline.
 */
const clock = require('./clock');

function makeLogger(name) {
  const stamp = () => {
    // Show the simulated wall-clock time in the farm's local zone (UTC+7).
    const d = new Date(clock.now() + 7 * 3600 * 1000);
    return d.toISOString().slice(11, 16);
  };
  return {
    info: (...a) => console.log(`[sim ${stamp()}] ${name}:`, ...a),
    warn: (...a) => console.warn(`[sim ${stamp()}] ${name}: WARN`, ...a),
    error: (...a) => console.error(`[sim ${stamp()}] ${name}: ERROR`, ...a),
  };
}

module.exports = { makeLogger };
