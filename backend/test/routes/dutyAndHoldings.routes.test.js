// One duty state for the picker (AGT-07), and no stopping an account that still holds
// parcels or cash without saying so (ADM-07).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');

const HO = { id: 'ho', role: 'admin', admin_role: 'Head Office', fname: 'Devi' };
const VCO = { id: 'vco1', role: 'admin', admin_role: 'VCO', fname: 'Kumar', district: 'Pudukkottai' };
const INCHARGE = { id: 'hi1', role: 'admin', admin_role: 'Hub Incharge', fname: 'Mala', district: 'Pudukkottai', hub_id: 'hub9' };
const RAVI = {
  id: 'a1', fname: 'Ravi', lname: 'K', role: 'admin', admin_role: 'Delivery Agent', status: 'active',
  district: 'Pudukkottai', emp_id: 'E1',
};
const on = { user_id: 'a1', checked_in_at: 'x', checked_out_at: null };
const gone = { ...on, checked_out_at: 'y' };
const order = (extra = {}) => ({
  id: 'o1', code: 'ORD1', stage: 4, status: 'VCO Verified', route: 'direct', cancelled: false,
  district: 'Pudukkottai', village: 'Perumanadu', delivery_hub_id: 'hub9', ...extra,
});
const db = (o, more = {}) => fakeSupabase({
  'orders:select': { data: o ? [o] : [] },
  'orders:update': (ctx) => ({ data: [{ ...o, ...ctx.payload }] }),
  'order_items:select': { data: [{ id: 'i1', name: 'Carrot', qty: 1, farmer_id: 'f1' }] },
  'users:select': { data: [RAVI] },
  'users:update': { data: [RAVI] },
  'employees:select': { data: [{ id: 'e1', emp_id: 'E1', fname: 'Ravi', deleted_at: null }] },
  'employees:update': { data: [{ id: 'e1' }] },
  'hubs:select': { data: [{ id: 'hub9', name: 'Hub', hub_incharge_id: null }] },
  ...more,
});
const notifs = (d) => d.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload));

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
const mount = async (route, d, user) => { app = await mountRoute(route, { supabase: d, user }); };

// ── AGT-07 ───────────────────────────────────────────────────────────────────
test('the picker reads check-in, not the old Ready date', async () => {
  for (const [rows, expected] of [[[on], true], [[gone], false], [[], false]]) {
    const stale = { ...RAVI, available_date: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) };
    await mount('delivery', db(order(), { 'users:select': { data: [stale] }, 'staff_attendance:select': { data: rows } }), VCO);
    const res = await app.get('/o1/eligible-agents?leg=delivery');
    assert.equal(res.body.all[0].ready_today, expected);
    await app.close();
    app = null;
  }
});

test('an off-duty agent cannot be assigned; a senior admin may override, on the record', async () => {
  const d = db(order(), { 'staff_attendance:select': { data: [gone] } });
  await mount('delivery', d, VCO);
  const res = await app.post('/o1/assign', { agent_id: 'a1', force: true });
  assert.equal(res.status, 400);
  assert.equal(res.body.reason, 'off_duty');
  assert.equal(d.callsTo('orders', 'update').length, 0);
  await app.close();
  await mount('delivery', d, HO);
  assert.equal((await app.post('/o1/assign', { agent_id: 'a1', force: true })).status, 200);
  assert.match(d.callsTo('order_history', 'insert')[0].payload.note, /off duty/);
});

test('a verify naming an agent who has gone home still goes through, without them', async () => {
  const d = db(order({ stage: 3, status: 'Packed' }), { 'staff_attendance:select': { data: [gone] } });
  await mount('delivery', d, VCO);
  const res = await app.post('/o1/scan', { route: 'direct', agent_id: 'a1', items: [{ id: 'i1', verified_qty: 1 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.note, /off duty/);
  const upd = d.callsTo('orders', 'update')[0].payload;
  assert.equal(upd.status, 'VCO Verified');
  assert.ok(!upd.agent_id);
  assert.ok(notifs(d).some((n) => n.user_id === 'vco1') && !notifs(d).some((n) => n.user_id === 'a1'));
});

test('a blocked account cannot be given a job', async () => {
  const d = db(order(), { 'users:select': { data: [{ ...RAVI, status: 'blocked' }] }, 'staff_attendance:select': { data: [on] } });
  await mount('delivery', d, INCHARGE);
  assert.equal((await app.post('/o1/assign', { agent_id: 'a1' })).body.reason, 'inactive');
});

test('an unreadable duty list is an error, not "nobody on duty"', async () => {
  mute = muteConsoleError();
  await mount('delivery', db(order(), { 'staff_attendance:select': { error: { message: 'down' } } }), VCO);
  assert.equal((await app.get('/o1/eligible-agents?leg=delivery')).status, 500);
});

test('the Ready switch of an older app checks the agent in', async () => {
  const d = db(null, { 'staff_attendance:upsert': { data: { id: 'x' } } });
  await mount('auth', d, RAVI);
  assert.equal((await app.patch('/me', { available: true, agent_lat: 10.3, agent_lng: 78.8 })).status, 200);
  const row = d.callsTo('staff_attendance', 'upsert')[0].payload;
  assert.equal(row.user_id, 'a1');
  assert.equal(row.check_in_lat, 10.3);
});

// ── ADM-07 ───────────────────────────────────────────────────────────────────
const held = (extra) => order({ agent_id: 'a1', agent_assign_status: 'accepted', agent_assigned_by: 'vco1', ...extra });

test('blocking someone with parcels asks first, then goes through and alerts', async () => {
  const d = db(held({ status: 'Picked Up', stage: 5 }));
  await mount('users', d, HO);
  const ask = await app.patch('/a1/status', { status: 'blocked', reason: 'Missing' });
  assert.equal(ask.status, 409);
  assert.equal(ask.body.reason, 'holding');
  assert.deepEqual(ask.body.holdings.in_hand, ['ORD1']);
  assert.equal(ask.body.can_force, true);
  assert.equal(d.callsTo('users', 'update').length, 0);

  const res = await app.patch('/a1/status', { status: 'blocked', reason: 'Missing', force: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(d.callsTo('orders', 'update').length, 0, 'a parcel in hand stays on their name');
  assert.ok(notifs(d).some((n) => n.user_id === 'vco1' && n.type === 'parcel_with_stopped_agent'));
});

test('a job not collected yet is freed, and its assigner asked to re-pick', async () => {
  const d = db(held());
  await mount('users', d, HO);
  assert.equal((await app.patch('/a1/status', { status: 'suspended', force: true })).status, 200);
  const upd = d.callsTo('orders', 'update')[0];
  assert.equal(upd.payload.agent_id, null);
  assert.ok(upd.filters.some(([op, c, v]) => op === 'eq' && c === 'agent_id' && v === 'a1'));
  assert.ok(notifs(d).some((n) => n.user_id === 'vco1' && n.type === 'agent_job_released'));
});

test('recent COD cash is raised too, in rupees', async () => {
  const d = db(null, {
    'orders:select': (ctx) => ({
      data: ctx.filters.some(([, c]) => c === 'pay_method') ? [{ id: 'x', total: 23500 }] : [],
    }),
  });
  await mount('users', d, HO);
  const { body } = await app.patch('/a1/status', { status: 'suspended' });
  assert.equal(body.holdings.cod_count, 1);
  assert.equal(body.holdings.amount, '235.00');
});

test('someone holding nothing is blocked at once', async () => {
  await mount('users', db(null), HO);
  assert.equal((await app.patch('/a1/status', { status: 'blocked', reason: 'Left' })).status, 200);
});

test('a block still goes through on force when holdings cannot be read', async () => {
  mute = muteConsoleError();
  await mount('users', db(null, { 'orders:select': { error: { message: 'down' } } }), HO);
  assert.equal((await app.patch('/a1/status', { status: 'blocked', reason: 'x' })).status, 500);
  assert.equal((await app.patch('/a1/status', { status: 'blocked', reason: 'x', force: true })).status, 200);
});

test('removal is refused outright while a parcel is with them', async () => {
  const d = db(held({ status: 'Out for Delivery', stage: 6 }));
  await mount('employees', d, { id: 'hr', role: 'admin', admin_role: 'HR Admin', fname: 'Hema', emp_id: 'E9', is_hr_admin: true });
  const res = await app.request('DELETE', '/e1?force=1');
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.can_force, false);
  assert.equal(d.callsTo('users', 'update').length, 0);
});
