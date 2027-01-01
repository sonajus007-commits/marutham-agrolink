// Each hub a parcel passes through scans it in and out (HUB-08).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { receivingHubs, dropHubId, attachHubLegs } = require('../../utils/hubStops');
const { orderInScope } = require('../../utils/scope');

const staff = (id, hub) => ({ id, role: 'admin', admin_role: 'Hub Incharge', fname: 'Mala', district: 'Pudukkottai', hub_id: hub });
const FIRST = staff('s1', 'h1');
const LAST = staff('s2', 'h2');
const HUBS = {
  h1: { id: 'h1', name: 'Alangudi Hub', district: 'Pudukkottai', hub_type: 'taluk', is_active: true },
  h2: { id: 'h2', name: 'Adyar Hub', district: 'Chennai', hub_type: 'taluk', is_active: true },
  m1: { id: 'm1', name: 'Pudukkottai Main', district: 'Pudukkottai', hub_type: 'main', is_active: true },
};
const order = (extra = {}) => ({
  id: 'o1', code: 'ORD1', stage: 5, status: 'In Transit', route: 'hub', cancelled: false, district: 'Pudukkottai',
  pickup_hub_id: 'h1', delivery_hub_id: 'h2', stop_hub_id: null, stop_left_at: null, next_hub_id: null,
  collection_agent_id: 'a1', collection_agent_name: 'Suresh', collection_assigned_by: 'vco1',
  delivery_address: { district: 'Chennai' }, ...extra,
});
const AT_FIRST = { stop_hub_id: 'h1' };
const SENT = { stop_hub_id: 'h1', stop_left_at: '2027-01-01T05:00:00+00:00', next_hub_id: 'h2' };

const db = (o, more = {}) => fakeSupabase({
  'orders:select': { data: [o] },
  'orders:update': (ctx) => ({ data: [{ ...o, ...ctx.payload }] }),
  'order_items:select': { data: [{ id: 'i1', verified_qty: 1 }, { id: 'i2', verified_qty: 2 }] },
  'hub_stops:insert': { data: [{ id: 'st1' }] },
  'hubs:select': (ctx) => {
    const f = JSON.stringify(ctx.filters);
    if (f.includes('hub_incharge_id') || f.includes('hub_manager_id')) return { data: [] }; // who runs which hub
    if (f.includes('"main"')) return { data: [HUBS.m1] };
    const hit = Object.values(HUBS).filter((h) => f.includes(`"${h.id}"`));
    return { data: hit };
  },
  ...more,
});
const GOOD = { hub_check: { items: 2, condition: 'good' } };
const updates = (d) => d.callsTo('orders', 'update').map((c) => c.payload);
const notifs = (d) => d.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload));

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
async function mount(d, user, route = 'delivery') {
  if (app) await app.close();
  app = await mountRoute(route, { supabase: d, user });
  return d;
}

test('who may take it in: the next hub, and always the last one', () => {
  assert.deepEqual(receivingHubs(order()), ['h1', 'h2']);
  assert.deepEqual(receivingHubs(order(AT_FIRST)), ['h2']);
  assert.deepEqual(receivingHubs(order({ ...SENT, next_hub_id: 'm1' })), ['m1', 'h2']);
  assert.deepEqual(receivingHubs(order({ pickup_hub_id: 'h2' })), ['h2'], 'one hub only: no stop');
  assert.deepEqual(receivingHubs(order({ status: 'At Hub' })), []);
});

test('the village agent hands it to the seller\'s hub, unless that is switched off', () => {
  assert.equal(dropHubId(order()), 'h1');
  assert.equal(dropHubId(order(), new Set(['h1'])), 'h2');
  assert.equal(dropHubId(order({ pickup_hub_id: null })), 'h2');
});

test('the first hub checks it in; the status stays In Transit', async () => {
  const d = await mount(db(order()), FIRST);
  const res = await app.post('/o1/hub-stop', { ...GOOD, hub_id: 'h1' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [u] = updates(d);
  assert.equal(u.stop_hub_id, 'h1');
  assert.equal(u.stop_left_at, null);
  assert.ok(!('status' in u) && !('stage' in u));
  const row = d.callsTo('hub_stops', 'insert')[0].payload;
  assert.equal(row.hub_id, 'h1');
  assert.equal(row.items_received, 2);
  assert.equal(row.items_expected, 2);
});

test('it needs the same check as any arrival', async () => {
  const d = await mount(db(order()), FIRST);
  assert.equal((await app.post('/o1/hub-stop', { hub_id: 'h1' })).body.reason, 'hub_check_required');
  const bad = await app.post('/o1/hub-stop', { hub_id: 'h1', hub_check: { items: 1, condition: 'good' } });
  assert.equal(bad.body.reason, 'photo_required');
  assert.equal(d.callsTo('hub_stops', 'insert').length, 0);
});

test('only the right hub can take it in', async () => {
  for (const [o, user, hub_id, status] of [
    [order(), FIRST, 'h2', 400], // the last hub uses the normal check-in
    [order(), FIRST, 'zz', 400],
    [order(), LAST, 'h1', 403],
    [order(AT_FIRST), FIRST, 'h1', 409],
    [order({ status: 'At Hub' }), FIRST, 'h1', 409],
    [order(), { ...FIRST, admin_role: 'Delivery Agent', id: 'a1' }, 'h1', 403],
  ]) {
    const d = await mount(db(o), user);
    assert.equal((await app.post('/o1/hub-stop', { ...GOOD, hub_id })).status, status, `${o.status} ${user.id} ${hub_id}`);
    assert.equal(updates(d).length, 0);
  }
});

test('if someone else moved it first, no stop is left behind', async () => {
  const d = await mount(db(order(), { 'orders:update': { data: [] } }), FIRST);
  assert.equal((await app.post('/o1/hub-stop', { ...GOOD, hub_id: 'h1' })).status, 409);
  assert.equal(d.callsTo('hub_stops', 'delete').length, 1);
});

test('sending it on: last hub first in the list, and the next hub is told', async () => {
  const d = await mount(db(order(AT_FIRST), { 'users:select': { data: [{ id: 's2' }] } }), FIRST);
  const list = await app.get('/o1/next-hubs');
  assert.deepEqual(list.body.hubs.map((h) => h.id), ['h2', 'm1']);
  assert.equal((await app.post('/o1/hub-depart', { hub_id: 'h1' })).status, 400);
  const res = await app.post('/o1/hub-depart', { hub_id: 'm1' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(updates(d)[0].next_hub_id, 'm1');
  assert.ok(updates(d)[0].stop_left_at);
  assert.equal(d.callsTo('hub_stops', 'update')[0].payload.next_hub_id, 'm1');
  assert.deepEqual(notifs(d).map((n) => [n.user_id, n.type]), [['s2', 'hub_parcel_coming']]);
});

test('only the hub that has it can send it', async () => {
  for (const [o, user, status] of [[order(), FIRST, 409], [order(SENT), FIRST, 409], [order(AT_FIRST), LAST, 403]]) {
    const d = await mount(db(o), user);
    assert.equal((await app.post('/o1/hub-depart', { hub_id: 'h2' })).status, status);
    assert.equal(updates(d).length, 0);
  }
});

test('the last hub receives it as At Hub, and a missed scan-out is recorded', async () => {
  for (const [stop, missed] of [[SENT, false], [AT_FIRST, true]]) {
    const d = await mount(db(order(stop)), LAST);
    const res = await app.post('/o1/scan', GOOD);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(updates(d)[0].status, 'At Hub');
    const labels = d.callsTo('order_history', 'insert').map((c) => c.payload.label);
    assert.equal(labels.includes('Hub scan missed'), missed);
    assert.ok(!labels.includes('Handed over at hub'), 'the village agent did not bring it here');
  }
});

test('the queue says where each parcel is and what this hub can do', async () => {
  const legs = async (user, o) => (await attachHubLegs(db(o), user, [order(o)]))[0].hub_leg;
  assert.deepEqual((await legs(FIRST, {})).receive.map((h) => h.id), ['h1']);
  assert.deepEqual((await legs(LAST, {})).receive.map((h) => h.id), ['h2']);
  const held = await legs(FIRST, AT_FIRST);
  assert.equal(held.at.name, 'Alangudi Hub');
  assert.equal(held.can_send, true);
  assert.deepEqual(held.receive, []);
  const gone = await legs(FIRST, SENT);
  assert.equal(gone.to.id, 'h2');
  assert.equal(gone.can_send, false);
  assert.deepEqual((await legs({ id: 'x', admin_role: 'Head Office' }, {})).receive.map((h) => h.id), ['h1', 'h2']);
  assert.deepEqual((await legs({ ...FIRST, hub_id: null }, {})).receive.map((h) => h.id), ['h1', 'h2'], 'no hub on record: the district stands in');
  await assert.rejects(attachHubLegs(db({}, { 'hubs:select': { error: { message: 'down' } } }), { admin_role: 'Head Office' }, [order()]));
});

test('a middle hub can open the parcel, and the agent is free once a hub has it', async () => {
  await mount(db(order()), FIRST); // puts the fake database in place first
  const { tieTo } = require('../../utils/staffHoldings');
  const mid = { ...staff('m', 'm1'), admin_role: 'Hub Manager' };
  assert.equal(await orderInScope(db(order()), mid, order()), false);
  assert.equal(await orderInScope(db(order()), mid, order({ ...SENT, next_hub_id: 'm1' })), true);
  assert.equal(tieTo(order(), 'a1').inHand, true);
  assert.equal(tieTo(order(SENT), 'a1'), null);
});

test('a failed hub read refuses, and saves nothing', async () => {
  mute = muteConsoleError();
  const d = await mount(db(order(), { 'hubs:select': { error: { message: 'down' } } }), FIRST);
  assert.equal((await app.post('/o1/hub-stop', { ...GOOD, hub_id: 'h1' })).status, 500);
  assert.equal(updates(d).length, 0);
});
