// Pickup deadline + hand back (AGT-10), and reassignment rules (AGT-11).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute } = require('../helpers/app');
const { sweepLatePickups, pickupClockFields } = require('../../utils/agentAssignment');

const VCO = { id: 'vco1', role: 'admin', admin_role: 'VCO', fname: 'Kumar', district: 'Pudukkottai' };
const RAVI = { id: 'a1', role: 'admin', admin_role: 'Delivery Agent', fname: 'Ravi', district: 'Pudukkottai' };
const HEAD = { id: 'ho', role: 'admin', admin_role: 'Head Office', fname: 'Devi' };
const SELVAM_ROW = {
  id: 'a2', fname: 'Selvam', lname: 'P', phone: '888', role: 'admin', admin_role: 'Delivery Agent',
  district: 'Pudukkottai', status: 'active',
};

const order = (extra = {}) => ({
  id: 'o1', code: 'ORD1', stage: 4, status: 'VCO Verified', route: 'direct', cancelled: false,
  district: 'Pudukkottai', village: 'Perumanadu', consumer_name: 'Priya', delivery_hub_id: 'hub9',
  agent_id: 'a1', agent_name: 'Ravi K', agent_assign_status: 'accepted', agent_assigned_by: 'vco1',
  ...extra,
});
const db = (o, more = {}) => fakeSupabase({
  'orders:select': { data: [o] },
  'orders:update': (ctx) => ({ data: [{ ...o, ...ctx.payload }] }),
  'users:select': { data: [SELVAM_ROW] },
  'staff_attendance:select': { data: [{ user_id: 'a2', checked_in_at: '2027-01-01T01:00:00Z', checked_out_at: null }] },
  'hubs:select': { data: [{ id: 'hub9', name: 'Pudukkottai Hub' }] },
  ...more,
});
const notifs = (d) => d.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload));
const has = (call, col, v) => call.filters.some(([op, c, x]) => op === 'eq' && c === col && x === v);

let app = null;
afterEach(async () => {
  if (app) { await app.close(); app = null; }
});

test('accepting a ready parcel starts the pickup clock', async () => {
  const d = db(order({ agent_assign_status: 'pending' }));
  app = await mountRoute('delivery', { supabase: d, user: RAVI });
  const res = await app.post('/o1/agent-response', { accept: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const mins = (new Date(d.callsTo('orders', 'update')[0].payload.agent_pickup_deadline) - Date.now()) / 60000;
  assert.ok(mins > 118 && mins <= 120, String(mins));
});

test('no clock before the parcel is ready, or for a job someone gave themselves', () => {
  assert.deepEqual(pickupClockFields(order({ route: 'hub', status: 'In Transit' })), {});
  assert.deepEqual(pickupClockFields(order({ agent_assigned_by: 'a1' })), {});
  assert.deepEqual(pickupClockFields(order({ agent_assign_status: 'pending' })), {});
});

test('arriving at the hub starts the clock for an agent who accepted early', async () => {
  const d = db(order({ route: 'hub', status: 'In Transit', stage: 5 }));
  app = await mountRoute('delivery', { supabase: d, user: HEAD });
  const res = await app.post('/o1/scan', { hub_check: { items: 1, condition: 'good' }, proof_photo: 'data:image/jpeg;base64,AA' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const upd = d.callsTo('orders', 'update')[0].payload;
  assert.equal(upd.status, 'At Hub');
  assert.ok(upd.agent_pickup_deadline);
});

test('hand back empties the leg and asks the assigner to re-pick', async () => {
  const d = db(order());
  app = await mountRoute('delivery', { supabase: d, user: RAVI });
  const res = await app.post('/o1/release', { reason: 'vehicle_problem', note: 'Puncture' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const upd = d.callsTo('orders', 'update')[0];
  assert.equal(upd.payload.agent_id, null);
  assert.ok(has(upd, 'status', 'VCO Verified') && has(upd, 'agent_id', 'a1'), 'guarded against a racing pickup');
  const n = notifs(d).find((x) => x.type === 'agent_job_released');
  assert.equal(n.user_id, 'vco1');
  assert.match(n.body, /Vehicle problem: Puncture/);
});

test('hand back is refused after pickup, without a reason, and for someone else’s job', async () => {
  const cases = [
    [order({ status: 'Picked Up', stage: 5 }), { reason: 'unwell' }, 409],
    [order(), {}, 400],
    [order({ agent_id: 'a2' }), { reason: 'unwell' }, 409],
  ];
  for (const [o, body, status] of cases) {
    const d = db(o);
    app = await mountRoute('delivery', { supabase: d, user: RAVI });
    const res = await app.post('/o1/release', body);
    assert.equal(res.status, status);
    assert.equal(d.callsTo('orders', 'update').length, 0);
    await app.close();
    app = null;
  }
});

test('a hand back that loses the race to a pickup answers 409 and alerts nobody', async () => {
  const d = db(order(), { 'orders:update': { data: [] } });
  app = await mountRoute('delivery', { supabase: d, user: RAVI });
  const res = await app.post('/o1/release', { reason: 'unwell' });
  assert.equal(res.status, 409);
  assert.equal(notifs(d).length, 0);
});

test('reassigning tells the agent who lost the job', async () => {
  const d = db(order());
  app = await mountRoute('delivery', { supabase: d, user: VCO });
  const res = await app.post('/o1/assign', { agent_id: 'a2' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(has(d.callsTo('orders', 'update')[0], 'status', 'VCO Verified'));
  assert.ok(notifs(d).some((n) => n.type === 'agent_job_removed' && n.user_id === 'a1'));
  assert.ok(notifs(d).some((n) => n.type === 'agent_job_offer' && n.user_id === 'a2'));
});

test('nobody can be reassigned once the parcel is collected, or the order cancelled', async () => {
  for (const [o, status] of [
    [order({ status: 'Picked Up' }), 409],
    [order({ status: 'Out for Delivery' }), 409],
    [order({ status: 'Delivered' }), 409],
    [order({ cancelled: true }), 400],
  ]) {
    const d = db(o);
    app = await mountRoute('delivery', { supabase: d, user: HEAD });
    const res = await app.post('/o1/assign', { agent_id: 'a2', force: true });
    assert.equal(res.status, status, o.status);
    assert.equal(d.callsTo('orders', 'update').length, 0);
    await app.close();
    app = null;
  }
});

test('late sweep alerts the agent and the assigner once, and un-assigns nobody', async () => {
  const d = fakeSupabase({
    'orders:select': (ctx) => ({ data: ctx.cols.includes('collection_agent_id') ? [] : [order()] }),
    'orders:update': { data: [{ id: 'o1' }] },
  });
  const sent = [];
  const { late } = await sweepLatePickups({ db: d, notify: async (id) => sent.push(id) });
  assert.equal(late, 1);
  assert.deepEqual(Object.keys(d.callsTo('orders', 'update')[0].payload), ['agent_late_alerted_at']);
  assert.deepEqual(sent, ['a1', 'vco1']);
});

test('late sweep: a pickup that raced it sends nothing', async () => {
  const d = fakeSupabase({
    'orders:select': (ctx) => ({ data: ctx.cols.includes('collection_agent_id') ? [] : [order()] }),
    'orders:update': { data: [] },
  });
  const sent = [];
  assert.equal((await sweepLatePickups({ db: d, notify: async (id) => sent.push(id) })).late, 0);
  assert.equal(sent.length, 0);
});
