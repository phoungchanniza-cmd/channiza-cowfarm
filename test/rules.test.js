// Gateway role 4: geofence rule, stale/missing timer, heat (THI) fan hysteresis, NH3.
const test = require('node:test');
const assert = require('node:assert/strict');
const { RulesEngine } = require('../gateway/rules');

const MIN = 60000;
const T0 = Date.parse('2026-12-03T08:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const engine = () => new RulesEngine({ cowIds: ['COW-017', 'COW-022'], shelterIds: [1], startMs: T0 });

const collarMsg = (t, { outside = false, source = 'gnss', battery = 3800 } = {}) => ({
  msg_type: 'collar', cow_id: 'COW-017', device_id: 'X', measured_at: iso(t), quality: 'ok',
  location: { source }, battery_mv: battery, flags: { outside_fence: outside, low_battery: false },
});
const shelterMsg = (t, thi, { fan = false, nh3 = 8 } = {}) => ({
  msg_type: 'shelter', shelter_id: 1, device_id: 'S1', measured_at: iso(t), quality: 'ok', thi, fan_on: fan, nh3_ppm: nh3,
});
const types = (actions, type) => actions.filter((a) => a.type === type);

test('geofence: alert only after 2 consecutive fixes outside, cleared when back inside', () => {
  const r = engine();
  assert.equal(types(r.onCollar(collarMsg(T0, { outside: true }), T0), 'raise').length, 0, 'one fix is not enough');
  const a2 = r.onCollar(collarMsg(T0 + MIN, { outside: true }), T0 + MIN);
  assert.equal(types(a2, 'raise').length, 1);
  assert.equal(a2[0].alert.type, 'geofence');
  assert.equal(a2[0].alert.severity, 'critical');
  assert.equal(types(r.onCollar(collarMsg(T0 + 2 * MIN, { outside: true }), T0 + 2 * MIN), 'raise').length, 0, 'not repeated');
  const back = r.onCollar(collarMsg(T0 + 3 * MIN), T0 + 3 * MIN);
  assert.equal(types(back, 'clear').length, 1);
});

test('geofence: outside, inside, outside does NOT alert (not consecutive)', () => {
  const r = engine();
  r.onCollar(collarMsg(T0, { outside: true }), T0);
  r.onCollar(collarMsg(T0 + MIN), T0 + MIN);
  assert.equal(types(r.onCollar(collarMsg(T0 + 2 * MIN, { outside: true }), T0 + 2 * MIN), 'raise').length, 0);
});

test('stale after 15 min, missing after 30 min, both cleared when the collar talks again', () => {
  const r = engine();
  r.onCollar(collarMsg(T0), T0); // COW-017 seen at T0; COW-022 baseline is also T0
  assert.equal(r.tick(T0 + 14 * MIN).length, 0);
  const stale = r.tick(T0 + 15 * MIN);
  assert.deepEqual(stale.map((a) => [a.alert.cow_id, a.alert.type]).sort(), [['COW-017', 'stale'], ['COW-022', 'stale']]);
  assert.equal(r.tick(T0 + 20 * MIN).length, 0, 'stale alert is not repeated every minute');
  const missing = r.tick(T0 + 30 * MIN);
  assert.equal(missing.length, 2);
  assert.ok(missing.every((a) => a.alert.type === 'missing' && a.alert.severity === 'critical'));
  const back = r.onCollar(collarMsg(T0 + 31 * MIN), T0 + 31 * MIN);
  assert.deepEqual(types(back, 'clear').map((a) => a.alert_type).sort(), ['missing', 'stale']);
  assert.equal(r.snapshot(T0 + 31 * MIN).cows.find((c) => c.cow_id === 'COW-017').status, 'live');
});

test('heat: THI > 72 must last 5 min before the fan turns ON', () => {
  const r = engine();
  let fanOn = null;
  for (let m = 0; m <= 5; m++) {
    const acts = r.onShelter(shelterMsg(T0 + m * MIN, 74));
    const f = types(acts, 'fan')[0];
    if (f && f.on) fanOn = m;
  }
  assert.equal(fanOn, 5, 'fan switches on exactly after 5 minutes above 72');
});

test('heat: a short spike above 72 does not switch the fan on', () => {
  const r = engine();
  r.onShelter(shelterMsg(T0, 75));
  r.onShelter(shelterMsg(T0 + 2 * MIN, 75));
  const acts = r.onShelter(shelterMsg(T0 + 3 * MIN, 71)); // drops below -> timer resets
  assert.equal(types(acts, 'fan').length, 0);
  assert.equal(types(r.onShelter(shelterMsg(T0 + 6 * MIN, 75)), 'fan').length, 0);
});

test('hysteresis: fan stays ON between 70 and 72, turns OFF after 10 min below 70', () => {
  const r = engine();
  for (let m = 0; m <= 5; m++) r.onShelter(shelterMsg(T0 + m * MIN, 74)); // fan ON at m = 5
  // 71 is in the dead band: no change for a long time
  for (let m = 6; m <= 30; m++) {
    const acts = r.onShelter(shelterMsg(T0 + m * MIN, 71, { fan: true }));
    assert.equal(types(acts, 'fan').length, 0, `no fan change at THI 71 (minute ${m})`);
  }
  // below 70: off only after 10 minutes
  let offAt = null;
  for (let m = 31; m <= 45; m++) {
    const acts = r.onShelter(shelterMsg(T0 + m * MIN, 68, { fan: true }));
    const f = types(acts, 'fan')[0];
    if (f && !f.on) { offAt = m; break; }
  }
  assert.equal(offAt, 41, 'fan off 10 minutes after THI first dropped below 70');
});

test('heat alert raised with the fan ON and cleared with the fan OFF', () => {
  const r = engine();
  let raised;
  for (let m = 0; m <= 5; m++) raised = raised || types(r.onShelter(shelterMsg(T0 + m * MIN, 76)), 'raise')[0];
  assert.equal(raised.alert.type, 'heat');
  let cleared;
  for (let m = 6; m <= 17; m++) cleared = cleared || types(r.onShelter(shelterMsg(T0 + m * MIN, 65, { fan: true })), 'clear')[0];
  assert.equal(cleared.alert_type, 'heat');
});

test('manual override wins over the automatic rule and is limited to 4 h', () => {
  const r = engine();
  const acts = r.setOverride(1, { on: false, minutes: 999 }, T0);
  assert.equal(acts[0].minutes, 240);
  for (let m = 0; m <= 10; m++) {
    assert.equal(types(r.onShelter(shelterMsg(T0 + m * MIN, 80)), 'fan').length, 0, 'auto rule must not switch on during override');
  }
});

test('NH3 > 25 ppm raises an alert (once), cleared below 20 ppm', () => {
  const r = engine();
  assert.equal(types(r.onShelter(shelterMsg(T0, 65, { nh3: 30 })), 'raise')[0].alert.type, 'nh3');
  assert.equal(types(r.onShelter(shelterMsg(T0 + MIN, 65, { nh3: 31 })), 'raise').length, 0);
  assert.equal(types(r.onShelter(shelterMsg(T0 + 2 * MIN, 65, { nh3: 22 })), 'clear').length, 0, 'still above 20');
  assert.equal(types(r.onShelter(shelterMsg(T0 + 3 * MIN, 65, { nh3: 15 })), 'clear').length, 1);
});

test('low battery alert', () => {
  const r = engine();
  const acts = r.onCollar(collarMsg(T0, { battery: 3290 }), T0);
  assert.equal(types(acts, 'raise')[0].alert.type, 'low_battery');
});
