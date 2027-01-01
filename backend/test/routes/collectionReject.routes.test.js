// At the farm gate (VCO-03): refuse some lines, refuse the whole parcel, or record a visit
// that found the seller not ready.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');

const VCO = { id: 'vco1', role: 'admin', admin_role: 'VCO', fname: 'Kumar', district: 'Pudukkottai' };
const AGENT = { id: 'a1', role: 'admin', admin_role: 'Delivery Agent', fname: 'Ravi', district: 'Pudukkottai' };
const LINES = [
  { id: 'i1', order_id: 'o1', farmer_id: 'f1', product_id: 'p1', name: 'Carrot', qty: 2, unit: 'kg', price: 5000, farmer_price: 4760, govt_price: null },
  { id: 'i2', order_id: 'o1', farmer_id: 'f1', product_id: 'p2', name: 'Potato', qty: 1, unit: 'kg', price: 10000, farmer_price: 9520, govt_price: null },
];
const order = (extra = {}) => ({
  id: 'o1', code: 'ORD1', status: 'Packed', stage: 3, route: 'direct', cancelled: false,
  district: 'Pudukkottai', village: 'Perumanadu', consumer_id: 'c1', seller_id: 'f1', pickup_hub_id: 'hub1',
  item_total: 20000, market_fee: 960, saved: 0, total: 23500,
  pay_status: 'pending', pay_method: 'Cash on Delivery', collection_attempts: 0, ...extra,
});
const db = (o, more = {}) => fakeSupabase({
  'orders:select': { data: [o] },
  'orders:update': (ctx) => ({ data: [{ ...o, ...ctx.payload }] }),
  'order_items:select': { data: LINES },
  'users:select': { data: [{ id: 'f1', orders_cancelled: 0 }] },
  'hubs:select': { data: [{ id: 'hub1', hub_incharge_id: null }] },
  ...more,
});
const notifs = (d) => d.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload));
const has = (call, col, v) => call.filters.some(([op, c, x]) => op === 'eq' && c === col && x === v);

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
const mount = async (d, user = VCO) => { app = await mountRoute('delivery', { supabase: d, user }); };

const PART = { items: [{ id: 'i1', reject_reason: 'spoiled' }, { id: 'i2', verified_qty: 1 }] };
const ALL = {
  items: [{ id: 'i1', reject_reason: 'spoiled' }, { id: 'i2', reject_reason: 'wrong_item' }],
  proof_photos: ['data:image/jpeg;base64,AAAA'],
};

test('a refused line comes off the bill and the rest is verified', async () => {
  const d = db(order());
  await mount(d);
  const res = await app.post('/o1/scan', PART);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const upd = d.callsTo('orders', 'update')[0].payload;
  assert.equal(upd.status, 'VCO Verified');
  assert.equal(upd.total, 13500);
  assert.equal(upd.item_total, 10000);
  const moved = d.callsTo('declined_order_items', 'insert')[0].payload;
  assert.deepEqual(moved.map((m) => [m.order_item_id, m.reason]), [['i1', 'Rejected at collection: Spoiled or damaged']]);
  assert.equal(d.callsTo('farmer_listings', 'update').length, 0, 'spoiled goods do not go back on sale');
  assert.ok(notifs(d).some((n) => n.user_id === 'f1' && n.type === 'collection_rejected'));
  assert.ok(notifs(d).some((n) => n.user_id === 'c1' && /will not be charged/.test(n.body)));
});

test('a prepaid customer is refunded for the refused line', async () => {
  const d = db(order({ pay_status: 'paid', pay_method: 'UPI' }));
  await mount(d);
  assert.equal((await app.post('/o1/scan', PART)).status, 200);
  const refund = d.callsTo('orders', 'update').map((c) => c.payload).find((p) => 'refund_amt' in p);
  assert.equal(refund.refund_amt, 10000);
});

test('if the order moved first, the refused line is put back and nobody is told', async () => {
  const d = db(order(), { 'orders:update': { data: [] } });
  await mount(d);
  assert.equal((await app.post('/o1/scan', PART)).status, 409);
  assert.deepEqual(d.callsTo('order_items', 'insert')[0].payload.map((l) => l.id), ['i1']);
  assert.equal(notifs(d).length, 0);
});

test('refusing every line cancels the parcel, guarded, without restocking', async () => {
  const d = db(order());
  await mount(d);
  const res = await app.post('/o1/scan', ALL);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.newStatus, 'Cancelled');
  const upd = d.callsTo('orders', 'update')[0];
  assert.equal(upd.payload.cancelled, true);
  assert.match(upd.payload.cancel_reason, /^Rejected at collection: Carrot \(Spoiled/);
  assert.ok(has(upd, 'status', 'Packed'));
  assert.equal(d.callsTo('farmer_listings', 'update').length, 0);
  assert.equal(d.callsTo('users', 'update')[0].payload.orders_cancelled, 1);
  assert.ok(notifs(d).some((n) => n.user_id === 'c1' && n.type === 'order_cancelled'));
});

test('refusing every line of a parcel that moved first changes nothing', async () => {
  const d = db(order(), { 'orders:update': { data: [] } });
  await mount(d);
  assert.equal((await app.post('/o1/scan', ALL)).status, 409);
  assert.equal(d.callsTo('order_history', 'insert').length, 0);
  assert.equal(notifs(d).length, 0);
});

test('an unknown reject reason is refused before anything is written', async () => {
  const d = db(order());
  await mount(d);
  const res = await app.post('/o1/scan', { items: [{ id: 'i1', reject_reason: 'toString' }, { id: 'i2', verified_qty: 1 }] });
  assert.equal(res.status, 400);
  assert.equal(d.calls.filter((c) => c.op !== 'select').length, 0);
});

test('seller not ready: the visit is counted, the order stays Packed, the seller is told', async () => {
  const d = db(order());
  await mount(d);
  const res = await app.post('/o1/collection-failed', { reason: 'not_packed', from_stage: 3 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const upd = d.callsTo('orders', 'update')[0];
  assert.equal(upd.payload.collection_attempts, 1);
  assert.ok(!('status' in upd.payload));
  assert.ok(has(upd, 'collection_attempts', 0) && has(upd, 'status', 'Packed'));
  assert.deepEqual(notifs(d).map((n) => n.user_id), ['f1']);
});

test('the second empty visit also tells the pickup hub', async () => {
  const d = db(order({ collection_attempts: 1 }), {
    'users:select': (ctx) => ({
      data: ctx.filters.some(([, c, v]) => c === 'admin_role' && v === 'Hub Incharge') ? [{ id: 'hi1' }] : [],
    }),
  });
  await mount(d);
  assert.equal((await app.post('/o1/collection-failed', { reason: 'seller_absent' })).body.attempts, 2);
  assert.deepEqual(notifs(d).map((n) => n.user_id), ['f1', 'hi1']);
});

test('a visit is refused for the wrong role, reason, or stage', async () => {
  const cases = [
    [AGENT, order(), { reason: 'not_packed' }, 403],
    [VCO, order(), { reason: 'bored' }, 400],
    [VCO, order({ status: 'VCO Verified', stage: 4 }), { reason: 'not_packed' }, 409],
    [VCO, order(), { reason: 'not_packed', from_stage: 2 }, 409],
  ];
  for (const [user, o, body, status] of cases) {
    const d = db(o);
    await mount(d, user);
    assert.equal((await app.post('/o1/collection-failed', body)).status, status);
    assert.equal(d.callsTo('orders', 'update').length, 0);
    await app.close();
    app = null;
  }
});

test('a failed database write reports an error, not a rejection', async () => {
  mute = muteConsoleError();
  const d = db(order(), { 'orders:update': { error: { message: 'down' } } });
  await mount(d);
  assert.equal((await app.post('/o1/scan', ALL)).status, 500);
  assert.equal(notifs(d).length, 0);
});

test('refusing the whole order needs a photo, unless the seller had none of it', async () => {
  const d = db(order());
  await mount(d);
  const res = await app.post('/o1/scan', { items: ALL.items });
  assert.equal(res.status, 400);
  assert.equal(res.body.reason, 'photo_required');
  assert.equal(d.callsTo('orders', 'update').length, 0);
  const none = ['i1', 'i2'].map((id) => ({ id, reject_reason: 'not_available' }));
  assert.equal((await app.post('/o1/scan', { items: none })).status, 200);
});
