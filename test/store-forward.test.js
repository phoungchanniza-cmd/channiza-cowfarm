// Gateway role 3 (store-and-forward) + cloud de-duplication, end to end
// without MQTT: the "publish" function writes straight into a cloud DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openGatewayDb } = require('../gateway/db');
const { StoreForward } = require('../gateway/store-forward');
const { openCloudDb, seedReference } = require('../cloud/db');
const { Ingest } = require('../cloud/ingest');
const { collar } = require('./helpers');

const T0 = Date.parse('2026-12-03T08:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const msg = (seq, t) => ({
  msg_type: 'collar', device_id: collar.dev_eui, cow_id: collar.cow_id, seq,
  measured_at: iso(t), gateway_rx_at: new Date(t + 1000).toISOString(),
  location: { source: 'gnss', lat: 14.0234, lon: 100.6124, hdop: 1, shelter_id: null },
  activity: { walk_min: 1, lie_min: 2, motion_index: 50 }, battery_mv: 3800,
  flags: { outside_fence: false, fast_mode: false, buffered: false }, quality: 'ok', reject_reason: null,
});

function setup() {
  const cloudDb = openCloudDb(':memory:');
  seedReference(cloudDb, { hashRounds: 4 });
  let now = T0 + 3600e3;
  const ingest = new Ingest(cloudDb, () => now);
  const delivered = [];
  const sf = new StoreForward({
    db: openGatewayDb(':memory:'),
    now: () => now,
    publish: async (topic, m) => {
      if (!sf.online) throw new Error('link down');
      delivered.push(m);
      ingest.telemetry(m);
    },
  });
  return { sf, ingest, cloudDb, delivered };
}

test('online: messages go straight to the cloud', async () => {
  const { sf, delivered } = setup();
  sf.setOnline(true);
  assert.equal(await sf.send('t', msg(1, T0), T0), 'sent');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].flags.buffered, false);
  assert.equal(sf.count(), 0);
});

test('offline: buffered locally, uploaded in measured_at order with original times, marked buffered', async () => {
  const { sf, delivered, cloudDb } = setup();
  sf.setOnline(false);
  // Arrive at the gateway in a jumbled order (e.g. a collar re-sending old data).
  for (const [seq, min] of [[3, 10], [1, 0], [4, 15], [2, 5]]) {
    assert.equal(await sf.send('t', msg(seq, T0 + min * 60000), T0 + min * 60000), 'buffered');
  }
  assert.equal(sf.count(), 4);
  assert.equal(delivered.length, 0);
  sf.setOnline(true);
  await sf.flush();
  assert.equal(sf.count(), 0);
  assert.deepEqual(delivered.map((m) => m.seq), [1, 2, 3, 4], 'oldest first');
  assert.ok(delivered.every((m) => m.flags.buffered === true));
  const rows = cloudDb.prepare('SELECT seq, measured_at, received_at, buffered FROM cow_positions ORDER BY id').all();
  assert.equal(rows[0].measured_at, T0, 'original measured_at is kept');
  assert.ok(rows.every((r) => r.received_at > r.measured_at && r.buffered === 1));
});

test('new messages during an outage queue behind the backlog (no overtaking)', async () => {
  const { sf, delivered } = setup();
  await sf.send('t', msg(1, T0), T0);
  await sf.send('t', msg(2, T0 + 60000), T0 + 60000);
  sf.online = true; // link up but the backlog is not uploaded yet
  assert.equal(await sf.send('t', msg(3, T0 + 120000), T0 + 120000), 'buffered', 'must not jump the queue');
  sf.online = false;
  sf.setOnline(true);
  await sf.flush();
  assert.deepEqual(delivered.map((m) => m.seq), [1, 2, 3]);
});

test('at-least-once: messages re-queued after a link loss are de-duplicated by the cloud', async () => {
  const { sf, ingest, cloudDb, delivered } = setup();
  sf.setOnline(true);
  for (let i = 1; i <= 5; i++) await sf.send('t', msg(i, T0 + i * 60000), T0 + i * 60000);
  sf.setOnline(false); // the last 3 are re-queued because delivery could not be confirmed
  assert.equal(sf.count(), 3);
  await sf.send('t', msg(6, T0 + 6 * 60000), T0 + 6 * 60000);
  sf.setOnline(true);
  await sf.flush();
  assert.deepEqual(delivered.map((m) => m.seq), [1, 2, 3, 4, 5, 3, 4, 5, 6], 'seq 3-5 delivered twice');
  assert.equal(ingest.stats.duplicates_dropped, 3);
  assert.equal(cloudDb.prepare('SELECT COUNT(*) n FROM cow_positions').get().n, 6, 'stored exactly once');
  assert.equal(ingest.stats.backlog.out_of_order, 0);
});

test('cloud de-duplication by (device_id, seq) and idempotent alerts', () => {
  const { ingest, cloudDb } = setup();
  assert.equal(ingest.telemetry(msg(7, T0)).kind, 'collar');
  assert.equal(ingest.telemetry(msg(7, T0)).kind, 'duplicate');
  const alert = { event: 'raise', alert_id: 'a-1', type: 'geofence', severity: 'critical', cow_id: 'COW-017', message: 'x', raised_at: iso(T0) };
  assert.equal(ingest.alert(alert).kind, 'alert_new');
  assert.equal(ingest.alert(alert).kind, 'duplicate');
  assert.equal(cloudDb.prepare('SELECT COUNT(*) n FROM alerts').get().n, 1);
});
