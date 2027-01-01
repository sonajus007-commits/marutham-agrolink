// The VCO tells a village's sellers when they will come (SEL-20).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { visitText, parseVisit } = require('../../utils/collectionVisit');

const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const VCO = { id: 'v1', role: 'admin', admin_role: 'VCO', fname: 'Kumar', village_town: 'Alangudi', hub_id: 'h1' };
const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const ord = (n, extra) => ({ id: id(n), code: `O${n}`, route: 'direct', collection_visit_from: null, collection_visit_to: null, ...extra });

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
async function mount(orders, { user = VCO, ...more } = {}) {
  const d = fakeSupabase({
    'orders:select': { data: orders },
    'orders:update': { data: orders.map((o) => ({ id: o.id })) },
    'order_items:select': { data: orders.map((o) => ({ id: o.id, order_id: o.id, farmer_id: o.seller || 's1' })) },
    ...more,
  });
  app = await mountRoute('delivery', { supabase: d, user });
  return d;
}
const told = (d) => d.callsTo('notifications', 'insert').map((c) => c.payload);

test('the words are in Indian time', () => {
  const now = Date.parse('2027-01-01T20:00:00Z'); // already 2 January in India
  assert.equal(visitText('2027-01-02T08:30:00Z', '2027-01-02T10:30:00Z', now), 'today, 2 pm to 4 pm');
  assert.equal(visitText('2027-01-03T00:30:00Z', '2027-01-03T02:45:00Z', now), 'tomorrow, 6 am to 8:15 am');
  assert.match(visitText('2027-01-04T06:30:00Z', '2027-01-04T07:30:00Z', now), /^4 Jan, 12 pm to 1 pm$/);
});

test('only a sensible window is accepted', () => {
  const ids = [id(1)];
  for (const b of [
    {}, { order_ids: [] }, { order_ids: ['x"),or('], from: at(1), to: at(2) },
    { order_ids: ids, from: at(1) }, { order_ids: ids, from: at(2), to: at(1) },
    { order_ids: ids, from: at(1), to: at(9) }, { order_ids: ids, from: at(-3), to: at(-1) },
    { order_ids: ids, from: at(80), to: at(81) }, { order_ids: ids, from: 5, to: 6 },
  ]) assert.ok(parseVisit(b).error, JSON.stringify(b));
  assert.ok(!parseVisit({ order_ids: ids, from: at(-1), to: at(1) }).error, 'a window already under way is fine');
});

test('each seller is told once, whatever they have waiting', async () => {
  const d = await mount([ord(1), ord(2), ord(3, { seller: 's2' }), ord(4, { route: 'split' })]);
  const res = await app.post('/collection-visit', { order_ids: [1, 2, 3, 4].map(id), from: at(1), to: at(3) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.sellers_told, 2);
  assert.deepEqual(told(d).map((n) => n.user_id).sort(), ['s1', 's2']);
  assert.match(told(d).find((n) => n.user_id === 's1').body, /2 orders/);
  assert.match(told(d).find((n) => n.user_id === 's2').body, /order O3/);
  const read = d.callsTo('orders', 'select')[0];
  assert.match(JSON.stringify(read), /Alangudi/, 'limited to this VCO\'s own list');
});

test('saving the same time again alerts nobody', async () => {
  const [from, to] = [at(1), at(3)];
  const d = await mount([ord(1, { collection_visit_from: from.replace('Z', '+00:00'), collection_visit_to: to })]);
  const res = await app.post('/collection-visit', { order_ids: [id(1)], from, to });
  assert.equal(res.status, 200);
  assert.equal(d.callsTo('orders', 'update').length, 0);
  assert.equal(told(d).length, 0);
});

test('taking the time back tells the seller', async () => {
  const d = await mount([ord(1, { collection_visit_from: at(1), collection_visit_to: at(3) })]);
  assert.equal((await app.post('/collection-visit', { order_ids: [id(1)], from: null, to: null })).status, 200);
  assert.equal(told(d)[0].title, 'Collection time cancelled');
});

test('a parcel collected meanwhile is not promised', async () => {
  const d = await mount([ord(1)], { 'orders:update': { data: [] } });
  assert.equal((await app.post('/collection-visit', { order_ids: [id(1)], from: at(1), to: at(2) })).status, 409);
  assert.equal(told(d).length, 0);
});

test('orders off the list, other roles and failed reads are refused', async () => {
  const body = { order_ids: [id(1)], from: at(1), to: at(2) };
  await mount([]);
  assert.equal((await app.post('/collection-visit', body)).status, 409);
  await app.close();
  await mount([ord(1)], { user: { ...VCO, admin_role: 'Delivery Agent' } });
  assert.equal((await app.post('/collection-visit', body)).status, 403);
  await app.close();
  mute = muteConsoleError();
  const d = await mount([ord(1)], { 'order_items:select': { error: { message: 'down' } } });
  assert.equal((await app.post('/collection-visit', body)).status, 500);
  assert.equal(d.callsTo('orders', 'update').length, 0);
});
