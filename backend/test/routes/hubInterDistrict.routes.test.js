// HUB-01 · a parcel that crosses districts. orders.district is the SELLER's district, and
// the hub queue, the agent picker and the assign check all used to read it, so the
// destination hub could neither see the parcel nor give it to a local agent.
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');

let app, mute;
beforeEach(() => { mute = muteConsoleError(); });
afterEach(async () => { mute.restore(); if (app) { await app.close(); app = null; } });

const INCHARGE = { id: 'hi', role: 'admin', admin_role: 'Hub Incharge', fname: 'I', district: 'Chennai', hub_id: 'hub-chennai' };
const DM = { id: 'dm', role: 'admin', admin_role: 'District Manager', fname: 'D', district: 'Chennai' };
const LOCAL = { id: 'local', fname: 'Local', role: 'admin', admin_role: 'Delivery Agent', status: 'active', district: 'Chennai' };
const FAR = { id: 'far', fname: 'Far', role: 'admin', admin_role: 'Delivery Agent', status: 'active', district: 'Madurai' };

const parcel = (o = {}) => ({
  id: 'o1', code: 'ORD1', route: 'hub', status: 'At Hub', stage: 6, cancelled: false,
  district: 'Madurai', village: 'Melur', delivery_village: 'Tambaram',
  delivery_address: { district: 'Chennai' }, delivery_hub_id: 'hub-chennai', ...o,
});
const dbFor = (order, extra = {}) => fakeSupabase({
  'orders:select': { data: [order] },
  'orders:update': { data: [order] },
  'order_history:insert': { data: [] },
  'order_items:select': { data: [] },
  'notifications:insert': { data: [] },
  'users:select': { data: [LOCAL, FAR] },
  'hubs:select': { data: [{ id: 'hub-chennai', name: 'Chennai Hub', district: 'Chennai' }] },
  ...extra,
});
const offered = async (order, extra) => {
  app = await mountRoute('delivery', { supabase: dbFor(order, extra), user: INCHARGE });
  return app.get('/o1/eligible-agents?leg=delivery');
};
const assign = async (order, agent, extra) => {
  const db = dbFor(order, { 'users:select': { data: [agent] }, ...extra });
  app = await mountRoute('delivery', { supabase: db, user: INCHARGE });
  return { db, res: await app.post('/o1/assign', { agent_id: agent.id }) };
};
const ids = (res) => res.body.all.map((a) => a.id);

describe('HUB-01 · choosing the last-mile agent', () => {
  test('the destination hub is offered its own district\'s agents', async () => {
    const res = await offered(parcel());
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(ids(res), ['local']);
  });

  test('an order with no district in its address uses the destination hub\'s', async () => {
    assert.deepEqual(ids(await offered(parcel({ delivery_address: null }))), ['local']);
  });

  test('a failed hub lookup is an error, not a quiet return to the seller\'s district', async () => {
    const res = await offered(parcel({ delivery_address: null }), { 'hubs:select': { error: { message: 'down' } } });
    assert.equal(res.status, 500);
  });

  test('before the parcel leaves the village, agents still come from the seller\'s district', async () => {
    assert.deepEqual(ids(await offered(parcel({ status: 'VCO Verified', stage: 4 }))), ['far']);
  });

  test('a direct order still uses the seller\'s district', async () => {
    assert.deepEqual(ids(await offered(parcel({ route: 'direct', status: 'Packed', stage: 3 }))), ['far']);
  });
});

describe('HUB-01 · assigning', () => {
  test('the local agent is accepted, with no override', async () => {
    const { db, res } = await assign(parcel(), LOCAL);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.override, undefined);
    assert.equal(db.callsTo('orders', 'update')[0].payload.agent_id, 'local');
  });

  test('an agent from the seller\'s district is refused, naming the right district', async () => {
    const { db, res } = await assign(parcel(), FAR);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /this order is in Chennai/);
    assert.equal(db.callsTo('orders', 'update').length, 0);
  });

  test('a failed hub lookup assigns nobody', async () => {
    const { db, res } = await assign(parcel({ delivery_address: null }), LOCAL, { 'hubs:select': { error: { message: 'down' } } });
    assert.equal(res.status, 500);
    assert.equal(db.callsTo('orders', 'update').length, 0);
  });
});

describe('HUB-01 · the queue', () => {
  // The fake records .or() without applying it, so these assert on what was asked for.
  const query = async (user, qs) => {
    const db = dbFor(parcel());
    app = await mountRoute('orders', { supabase: db, user });
    assert.equal((await app.get('/' + qs)).status, 200);
    return JSON.stringify(db.callsTo('orders', 'select')[0]).replace(/\\"/g, "'");
  };

  test('an Incharge gets parcels bound for their hub, or for their district when no hub was named', async () => {
    const q = await query(INCHARGE, '?route=hub');
    assert.match(q, /delivery_hub_id\.eq\.hub-chennai/);
    assert.match(q, /and\(delivery_hub_id\.is\.null,delivery_address->>district\.eq\.'Chennai'\)/);
  });

  test('an Incharge with no hub set gets parcels bound for their district', async () => {
    assert.match(await query({ ...INCHARGE, hub_id: null }, '?route=hub'), /delivery_address->>district\.eq\.'Chennai'/);
  });

  test('a District Manager gets inbound parcels, split parts included, in the hub queue only', async () => {
    const hub = await query(DM, '?route=hub');
    assert.match(hub, /delivery_address->>district\.eq\.'Chennai'/);
    assert.doesNotMatch(hub, /"parent_order_id",null/);
    await app.close();
    const orders = await query(DM, '');
    assert.doesNotMatch(orders, /delivery_address->>district\.eq/);
    assert.match(orders, /"parent_order_id",null/);
  });
});
