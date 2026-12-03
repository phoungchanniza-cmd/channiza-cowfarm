/**
 * gateway/db.js
 * -------------
 * The gateway's own small SQLite database (data/gateway.db). It must survive
 * an internet outage AND a gateway restart, so everything that matters for
 * reliability is on disk, not only in memory:
 *
 *   device_state   last accepted frame counter per device (replay protection),
 *                  last accepted GPS fix (for the "GPS jump" filter),
 *                  downlink counter (for signing commands to nodes)
 *   buffer         store-and-forward queue: messages waiting for the cloud,
 *                  ordered by the original measured_at time
 *   local_alerts   alerts raised at the edge (shown on the gateway console)
 *   rejects        log of rejected radio frames (bad MIC, replay, ...)
 */
const Database = require('better-sqlite3');

function openGatewayDb(file = ':memory:') {
  const db = new Database(file);
  db.pragma('journal_mode = WAL'); // safe, fast writes
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_state (
      dev_eui      TEXT PRIMARY KEY,
      last_fcnt    INTEGER NOT NULL DEFAULT 0,
      down_fcnt    INTEGER NOT NULL DEFAULT 0,
      last_lat     REAL,
      last_lon     REAL,
      last_fix_at  INTEGER,          -- measured_at of the last accepted GPS fix (ms)
      jump_rejects INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS buffer (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      topic    TEXT    NOT NULL,
      sort_ts  INTEGER NOT NULL,     -- measured_at (ms) used to upload in time order
      payload  TEXT    NOT NULL,     -- the JSON message exactly as it will be sent
      queued_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_buffer_order ON buffer (sort_ts, id);
    CREATE TABLE IF NOT EXISTS local_alerts (
      alert_id   TEXT PRIMARY KEY,
      type       TEXT, severity TEXT, subject TEXT, message TEXT,
      raised_at  INTEGER, cleared_at INTEGER,
      uploaded   INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS rejects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dev_eui TEXT, fcnt INTEGER, reason TEXT, rx_at INTEGER
    );
  `);
  return db;
}

module.exports = { openGatewayDb };
