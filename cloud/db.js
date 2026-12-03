/**
 * cloud/db.js — cloud database schema (SQLite)
 * --------------------------------------------
 * Reference tables (what exists on the farm):
 *   shelters, cows, devices, device_assignments (collar <-> cow over time),
 *   geofences, users, sessions
 * Time-series tables (what was measured):
 *   cow_positions, cow_activity, shelter_readings
 * Event / audit tables:
 *   alerts, uplinks (de-duplication ledger), rejected_messages, fan_commands
 *
 * Every time-series row stores TWO times:
 *   measured_at  when the device measured it (device clock) — used everywhere in the UI
 *   received_at  when the cloud stored it (server clock)    — shows upload delay / back-fill
 * Times are stored as INTEGER epoch milliseconds (fast to index and compare).
 */
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { farm, devices } = require('../shared/config');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shelters (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  polygon_json  TEXT NOT NULL,              -- [[lat, lon], ...]
  fan_on        INTEGER NOT NULL DEFAULT 0,
  fan_mode      TEXT NOT NULL DEFAULT 'auto', -- auto | manual
  override_until INTEGER
);
CREATE TABLE IF NOT EXISTS cows (
  id             TEXT PRIMARY KEY,           -- COW-001
  name           TEXT,
  breed          TEXT,
  home_shelter_id INTEGER REFERENCES shelters(id)
);
CREATE TABLE IF NOT EXISTS devices (
  dev_eui      TEXT PRIMARY KEY,
  type         TEXT NOT NULL,                -- collar | shelter_node
  shelter_id   INTEGER REFERENCES shelters(id),
  battery_mv   INTEGER,
  last_seen_at INTEGER,
  last_seq     INTEGER
);
-- A collar can be moved to another cow: keep the history with validity periods.
CREATE TABLE IF NOT EXISTS device_assignments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  dev_eui    TEXT NOT NULL REFERENCES devices(dev_eui),
  cow_id     TEXT NOT NULL REFERENCES cows(id),
  valid_from INTEGER NOT NULL,
  valid_to   INTEGER                         -- NULL = still assigned
);
CREATE INDEX IF NOT EXISTS idx_assign_dev ON device_assignments (dev_eui, valid_from);
CREATE TABLE IF NOT EXISTS geofences (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'permitted',
  polygon_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cow_positions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  cow_id        TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  seq           INTEGER,
  measured_at   INTEGER NOT NULL,
  gateway_rx_at INTEGER,
  received_at   INTEGER NOT NULL,
  source        TEXT NOT NULL,               -- gnss | ble
  lat REAL, lon REAL, hdop REAL,
  shelter_id    INTEGER,
  outside_fence INTEGER NOT NULL DEFAULT 0,
  fast_mode     INTEGER NOT NULL DEFAULT 0,
  buffered      INTEGER NOT NULL DEFAULT 0,  -- 1 = arrived late from the gateway buffer (back-filled)
  quality       TEXT NOT NULL DEFAULT 'ok',  -- ok | rejected
  reject_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_pos_cow_time ON cow_positions (cow_id, measured_at);
CREATE TABLE IF NOT EXISTS cow_activity (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  cow_id       TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  seq          INTEGER,
  measured_at  INTEGER NOT NULL,
  received_at  INTEGER NOT NULL,
  walk_min     INTEGER, lie_min INTEGER, motion_index INTEGER,
  battery_mv   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_act_cow_time ON cow_activity (cow_id, measured_at);
CREATE TABLE IF NOT EXISTS shelter_readings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shelter_id    INTEGER NOT NULL,
  device_id     TEXT NOT NULL,
  seq           INTEGER,
  measured_at   INTEGER NOT NULL,
  gateway_rx_at INTEGER,
  received_at   INTEGER NOT NULL,
  temp_c REAL, rh_pct REAL, co2_ppm REAL, nh3_ppm REAL, thi REAL,
  fan_on        INTEGER, fan_mode TEXT,
  ble_count     INTEGER,
  buffered      INTEGER NOT NULL DEFAULT 0,
  quality       TEXT NOT NULL DEFAULT 'ok',
  reject_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_shelter_time ON shelter_readings (shelter_id, measured_at);
CREATE TABLE IF NOT EXISTS alerts (
  id              TEXT PRIMARY KEY,          -- UUID created by the gateway (idempotent)
  type            TEXT NOT NULL,             -- geofence | stale | missing | heat | nh3 | low_battery
  severity        TEXT NOT NULL,             -- critical | warning | info
  cow_id          TEXT, shelter_id INTEGER, device_id TEXT,
  message         TEXT,
  value           REAL,
  raised_at       INTEGER NOT NULL,          -- measured time at the edge
  received_at     INTEGER NOT NULL,
  buffered        INTEGER NOT NULL DEFAULT 0,
  acknowledged_by TEXT,
  acknowledged_at INTEGER,
  cleared_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts (acknowledged_at, raised_at);
-- De-duplication ledger: one row per (device_id, seq) ever accepted.
CREATE TABLE IF NOT EXISTS uplinks (
  device_id   TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  msg_type    TEXT NOT NULL,
  measured_at INTEGER,
  received_at INTEGER NOT NULL,
  buffered    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, seq)
);
CREATE TABLE IF NOT EXISTS rejected_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     TEXT, seq INTEGER, reason TEXT, raw_b64 TEXT,
  gateway_rx_at INTEGER, received_at INTEGER
);
CREATE TABLE IF NOT EXISTS fan_commands (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  shelter_id   INTEGER, action TEXT, minutes INTEGER,
  requested_by TEXT, requested_at INTEGER
);
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,               -- bcrypt
  role          TEXT NOT NULL CHECK (role IN ('owner', 'worker', 'vet')),
  display_name  TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL                -- real time (ms)
);
`;

/** Demo users (printed in the README). Passwords are stored only as bcrypt hashes. */
const DEMO_USERS = [
  { username: 'owner', password: 'owner123', role: 'owner', display_name: 'Farm Owner' },
  { username: 'worker', password: 'worker123', role: 'worker', display_name: 'Farm Worker' },
  { username: 'vet', password: 'vet123', role: 'vet', display_name: 'Veterinarian' },
];

function openCloudDb(file = ':memory:') {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

/** Insert farm, devices, cows and users from config (only if empty). */
function seedReference(db, { validFrom = 0, hashRounds = 10 } = {}) {
  if (db.prepare('SELECT COUNT(*) n FROM cows').get().n > 0) return;
  const tx = db.transaction(() => {
    const insShelter = db.prepare('INSERT INTO shelters (id, name, polygon_json) VALUES (?, ?, ?)');
    for (const s of farm.shelters) insShelter.run(s.id, s.name, JSON.stringify(s.polygon));
    const g = farm.geofence;
    db.prepare('INSERT INTO geofences (id, name, kind, polygon_json) VALUES (?, ?, ?, ?)').run(g.id, g.name, g.kind, JSON.stringify(g.polygon));
    const insCow = db.prepare('INSERT INTO cows (id, name, breed, home_shelter_id) VALUES (?, ?, ?, ?)');
    const insDev = db.prepare('INSERT INTO devices (dev_eui, type, shelter_id) VALUES (?, ?, ?)');
    const insAsg = db.prepare('INSERT INTO device_assignments (dev_eui, cow_id, valid_from) VALUES (?, ?, ?)');
    for (const c of devices.collars) {
      insCow.run(c.cow_id, c.cow_name, c.breed, c.home_shelter_id);
      insDev.run(c.dev_eui, 'collar', null);
      insAsg.run(c.dev_eui, c.cow_id, validFrom);
    }
    for (const s of devices.shelter_nodes) insDev.run(s.dev_eui, 'shelter_node', s.shelter_id);
    const insUser = db.prepare('INSERT INTO users (username, password_hash, role, display_name) VALUES (?, ?, ?, ?)');
    for (const u of DEMO_USERS) insUser.run(u.username, bcrypt.hashSync(u.password, hashRounds), u.role, u.display_name);
  });
  tx();
}

module.exports = { openCloudDb, seedReference, DEMO_USERS };
