// The arrival check at the hub (HUB-04), and no new parcels for a switched-off hub (HUB-11).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { resolveTalukHubId } = require('../../utils/hubResolver');

const HUB = { id: 'hi1', role: 'admin', admin_role: 'Hub Incharge', fname: 'Mala', district: 'Pudukkottai', hub_id: 'h1' };
const VCO = { id: 'vco1', role: 'admin', admin_role: 'VCO', fname: 'Kumar', district: 'Pudukkottai' };
const HO = { id: 'ho', role: 'admin', role_key: 'admin', admin_role: 'Head Office', fname: 'Devi' };
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const PHOTO = 'data:image/jpeg;base64,AAAA';
const order = (extra = {}) => ({
  id: 'o1', code: 'ORD1', stage: 5, status: 'In Transit', route: 'hub', cancelled: false,
  district: 'Pudukkottai', village: 'Perumanadu', delivery_hub_id: 'h1', collection_assigned_by: 'vco1',
  delivery_address: { district: 'Pudukkottai', taluk: 'Alangudi' }, ...extra,
});
const db = (o, more = {}) => fakeSupabase({
  'orders:select': { data: o ? [o] : [] },
  'orders:update': (ctx) => ({ data: [{ ...o, ...ctx.payload }] }),
  'order_items:select': { data: [{ id: 'i1', name: 'A', qty: 1, verified_qty: 1 }, { id: 'i2', name: 'B', qty: 1, verified_qty: null }, { id: 'i3', name: 'C', qty: 1, verified_qty: '0' }] },
  'hubs:select': { data: [{ id: 'h1', name: 'Alangudi Hub', hub_manager_id: 'hm1', is_active: true }] },
  ...more,
});
const notifs = (d) => d.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload));
const updates = (d) => d.callsTo('orders', 'update').map((c) => c.payload);

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
const mount = async (route, d, user) => { app = await mountRoute(route, { supabase: d, user }); };

// ── HUB-04 ───────────────────────────────────────────────────────────────────
test('a good parcel is received with its count, condition and location', async () => {
  const d = db(order());
  await mount('delivery', d, HUB);
  const res = await app.post('/o1/scan', { hub_check: { items: 2, condition: 'good' }, lat: 10.3, lng: 78.8 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const u = updates(d)[0];
  assert.equal(u.status, 'At Hub');
  assert.equal(u.hub_items_received, 2);
  assert.equal(u.hub_items_expected, 2, 'a line weighed at zero never travelled');
  assert.equal(u.hub_condition, 'good');
  assert.equal(u.hub_lat, 10.3);
  assert.ok(u.hub_received_at);
  assert.equal(notifs(d).filter((n) => n.type === 'hub_arrival_problem').length, 0);
});

test('a bad or missing check moves nothing', async () => {
  const d = db(order());
  await mount('delivery', d, HUB);
  for (const [body, reason] of [
    [{}, 'hub_check_required'],
    [{ hub_check: { items: '2', condition: 'good' } }, 'hub_check_items'],
    [{ hub_check: { items: 0, condition: 'good' } }, 'hub_check_empty'],
    [{ hub_check: { items: 2, condition: 'toString' } }, 'hub_check_condition'],
    [{ hub_check: { items: 2, condition: 'damaged' } }, 'photo_required'],
    [{ hub_check: { items: 1, condition: 'good' } }, 'photo_required'],
  ]) {
    const res = await app.post('/o1/scan', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.reason, reason);
  }
  assert.equal(updates(d).length, 0);
});

test('a problem keeps the photo and tells the VCO and the hub manager', async () => {
  const d = db(order());
  await mount('delivery', d, HUB);
  const res = await app.post('/o1/scan', { hub_check: { items: 1, condition: 'damaged', note: 'Crate broke' }, proof_photo: PHOTO });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(d.callsTo('order_proofs', 'insert')[0].payload.kind, 'hub');
  const sent = notifs(d).filter((n) => n.type === 'hub_arrival_problem');
  assert.deepEqual(sent.map((n) => n.user_id).sort(), ['hm1', 'vco1']);
  assert.match(sent[0].body, /1 of 2 items, damaged.*Crate broke/);
});

test('unreadable items are an error, not a count of zero', async () => {
  mute = muteConsoleError();
  const d = db(order(), { 'order_items:select': { error: { message: 'down' } } });
  await mount('delivery', d, HUB);
  assert.equal((await app.post('/o1/scan', { hub_check: { items: 2, condition: 'good' } })).status, 500);
  assert.equal(updates(d).length, 0);
});

test('the buyer sees neither the hub check nor its photo', async () => {
  const buyer = { id: 'c1', role: 'consumer', fname: 'Asha' };
  const o = order({ consumer_id: 'c1', hub_condition: 'damaged', hub_note: 'x' });
  const d = db(o, { 'users:select': { data: [] } });
  await mount('orders', d, buyer);
  const res = await app.get('/o1');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(!('hub_condition' in res.body.order) && !('hub_note' in res.body.order));
  await app.close();
  await mount('delivery', d, buyer);
  await app.get('/o1/proofs');
  const kinds = d.callsTo('order_proofs', 'select').pop().filters.find(([op, c]) => op === 'in' && c === 'kind')[2];
  assert.ok(!kinds.includes('hub'));
});

// ── HUB-11 ───────────────────────────────────────────────────────────────────
test('new orders are only matched to hubs that are switched on', async () => {
  const d = db(null);
  await resolveTalukHubId(d, { state: 'Tamil Nadu', district: 'Pudukkottai', taluk: 'Alangudi' });
  assert.ok(d.callsTo('hubs', 'select')[0].filters.some(([op, c, v]) => op === 'eq' && c === 'is_active' && v === true));
});

const verify = { route: 'hub', items: ['i1', 'i2', 'i3'].map((id) => ({ id, verified_qty: 1 })) };
const hubsWith = (others) => ({
  'hubs:select': (ctx) => (ctx.single
    ? { data: [{ id: 'h1', name: 'Old Hub', is_active: false }] }
    : { data: others }),
});

test('verifying onto a switched-off hub sends the parcel to the next one and says so', async () => {
  for (const body of [verify, { ...verify, delivery_hub_id: 'h1' }]) {
    const d = db(order({ stage: 3, status: 'Packed' }), hubsWith([{ id: 'h2', name: 'New Hub', taluk: 'Alangudi' }]));
    await mount('delivery', d, VCO);
    const res = await app.post('/o1/scan', body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(updates(d)[0].delivery_hub_id, 'h2');
    assert.ok(notifs(d).some((n) => n.user_id === 'vco1' && /New Hub/.test(n.body)));
    await app.close();
    app = null;
  }
});

test('with no other hub the switched-off one is still dropped', async () => {
  const d = db(order({ stage: 3, status: 'Packed' }), hubsWith([]));
  await mount('delivery', d, VCO);
  assert.equal((await app.post('/o1/scan', verify)).status, 200);
  assert.equal(updates(d)[0].delivery_hub_id, null);
});

test('the hub picker does not preselect a switched-off hub', async () => {
  const d = db(order({ stage: 3, status: 'Packed' }), hubsWith([{ id: 'h2', name: 'New Hub', taluk: 'Alangudi' }]));
  await mount('delivery', d, VCO);
  const { body } = await app.get('/o1/delivery-hubs');
  assert.equal(body.current_hub_id, null);
  assert.equal(body.suggested_hub_id, 'h2');
});

test('switching off a hub that holds parcels asks first', async () => {
  const d = db(order(), { 'hubs:update': { data: [{ id: 'h1', is_active: false }] } });
  await mount('hubs', d, HO);
  const ask = await app.patch('/h1', { is_active: false });
  assert.equal(ask.status, 409);
  assert.equal(ask.body.reason, 'hub_has_parcels');
  assert.deepEqual(ask.body.parcels, ['ORD1']);
  assert.equal(d.callsTo('hubs', 'update').length, 0);
  assert.equal((await app.patch('/h1', { is_active: false, force: true })).status, 200);
});

test('an empty hub, or one already off, saves without asking', async () => {
  const saved = { 'hubs:update': { data: [{ id: 'h1' }] } };
  await mount('hubs', db(null, saved), HO);
  assert.equal((await app.patch('/h1', { is_active: false })).status, 200);
  await app.close();
  await mount('hubs', db(order(), { ...saved, 'hubs:select': { data: [{ id: 'h1', is_active: false }] } }), HO);
  assert.equal((await app.patch('/h1', { is_active: false, name: 'X' })).status, 200);
});
