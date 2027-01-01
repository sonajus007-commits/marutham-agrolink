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
  'staff_attendance:select': { data: [LOCAL, FAR].map((a) => ({ user_id: a.id, checked_in_at: 'x', checked_out_at: null })) },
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
  const query = async (user, qs, extra) => {
    const db = dbFor(parcel(), extra);
    app = await mountRoute('orders', { supabase: db, user });
    assert.equal((await app.get('/' + qs)).status, 200);
    return JSON.stringify(db.callsTo('orders', 'select')[0]).replace(/\\"/g, "'");
  };

  test('an Incharge with no hub set gets parcels bound for their district', async () => {
    assert.match(await query({ ...INCHARGE, hub_id: null }, '?route=hub', { 'hubs:select': { data: [] } }), /delivery_address->>district\.eq\.'Chennai'/);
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

describe('HUB-02 · the queue is the hub\'s, not the district\'s', () => {
  const NAMED = { 'hubs:select': { data: [{ id: 'hub-named', district: 'Chennai' }] } };
  const NONE = { 'hubs:select': { data: [] } };
  const HUB_MGR = { ...INCHARGE, id: 'hm', admin_role: 'Hub Manager' };
  const terms = async (user, qs, extra) => {
    const db = dbFor(parcel(), extra);
    app = await mountRoute('orders', { supabase: db, user });
    const res = await app.get('/' + qs);
    return { db, res, q: JSON.stringify(db.callsTo('orders', 'select')[0] || {}).replace(/\\"/g, "'") };
  };

  for (const [who, user] of [['Incharge', INCHARGE], ['Hub Manager', HUB_MGR]]) {
    test(`${who}: only parcels bound for their hubs, or for no named hub in their district`, async () => {
      const { q } = await terms(user, '?route=hub', NONE);
      assert.match(
        q,
        /"delivery_hub_id\.in\.\(hub-chennai\),and\(status\.eq\.'In Transit',or\(pickup_hub_id\.in\.\(hub-chennai\),stop_hub_id\.in\.\(hub-chennai\),next_hub_id\.in\.\(hub-chennai\)\)\),and\(delivery_hub_id\.is\.null,or\(district\.eq\.'Chennai',delivery_address->>district\.eq\.'Chennai'\)\)"/,
      );
    });
  }

  test('a hub named on the Hubs page counts, whatever hub the account carries', async () => {
    const { q, db } = await terms(INCHARGE, '?route=hub', NAMED);
    assert.match(q, /delivery_hub_id\.in\.\(hub-named,hub-chennai\)/);
    assert.match(JSON.stringify(db.callsTo('hubs', 'select')[0]), /"hub_incharge_id","hi"/);
  });

  test('a failed hub lookup is an error, not an empty or district-wide queue', async () => {
    const { res } = await terms(INCHARGE, '?route=hub', { 'hubs:select': { error: { message: 'down' } } });
    assert.equal(res.status, 500);
  });

  test('the general Orders list keeps its district view', async () => {
    const { q } = await terms(INCHARGE, '', NONE);
    assert.match(q, /"district\.eq\.'Chennai',delivery_hub_id\.in\.\(hub-chennai\)"/);
  });

  const act = async (user, order, path, body, hubs) => {
    const db = dbFor(order, { 'users:select': { data: [LOCAL] }, 'hubs:select': { data: hubs } });
    app = await mountRoute('delivery', { supabase: db, user });
    return { db, res: await app.post(path, body) };
  };

  test('another hub in the same district cannot name the agent or release the parcel', async () => {
    const other = parcel({ district: 'Chennai', delivery_hub_id: 'hub-other' });
    for (const [path, body] of [['/o1/assign', { agent_id: 'local' }], ['/o1/scan', {}]]) {
      const { db, res } = await act(INCHARGE, other, path, body, []);
      assert.equal(res.status, 403, path);
      assert.match(res.body.error, /different hub/);
      assert.equal(db.callsTo('orders', 'update').length, 0);
      await app.close();
    }
  });

  test('the Incharge named on the hub can check a parcel in, though their account names another', async () => {
    const { res } = await act({ ...INCHARGE, hub_id: 'hub-main' }, parcel({ status: 'In Transit', stage: 5 }), '/o1/scan',
      { hub_check: { items: 1, condition: 'good' }, proof_photo: 'data:image/jpeg;base64,AA' }, [{ id: 'hub-chennai' }]);
    assert.equal(res.status, 200, res.text);
  });

  test('a District Manager can still assign for any hub in the district', async () => {
    const { res } = await act(DM, parcel({ delivery_hub_id: 'hub-other' }), '/o1/assign', { agent_id: 'local' }, []);
    assert.equal(res.status, 200, res.text);
  });
});
