// HUB-09 · the Hubs page names an Incharge on the hub row; alerts read users.hub_id. The two
// were never kept in step, so the person named on the hub was not told about its parcels.
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { hubInchargeIds } = require('../../utils/scope');

let app, mute;
beforeEach(() => { mute = muteConsoleError(); });
afterEach(async () => { mute.restore(); if (app) { await app.close(); app = null; } });

const incharge = (id, o = {}) => ({ id, role: 'admin', admin_role: 'Hub Incharge', status: 'active', deleted_at: null, hub_id: null, ...o });
const DOWN = { error: { message: 'down' } };

describe('HUB-09 · who is alerted about a hub', () => {
  const who = (named, users, extra = {}) => hubInchargeIds(fakeSupabase({
    'hubs:select': { data: [{ id: 'h1', hub_incharge_id: named }] }, 'users:select': { data: users }, ...extra,
  }), 'h1');

  test('the person named on the hub, even if their account names another', async () => {
    assert.deepEqual(await who('a', [incharge('a', { hub_id: 'main' })]), ['a']);
  });
  test('the person whose account names the hub, and nobody twice', async () => {
    assert.deepEqual((await who('a', [incharge('a', { hub_id: 'h1' }), incharge('b', { hub_id: 'h1' })])).sort(), ['a', 'b']);
  });
  test('not someone who has left, is blocked, or changed role', async () => {
    for (const gone of [{ deleted_at: '2026-01-01' }, { status: 'blocked' }, { admin_role: 'VCO' }]) {
      assert.deepEqual(await who('a', [incharge('a', gone)]), []);
    }
  });
  test('one failed lookup still leaves the other answer', async () => {
    assert.deepEqual(await who('a', [incharge('b', { hub_id: 'h1' })], { 'hubs:select': DOWN }), ['b']);
  });
  test('no hub, nobody', async () => assert.deepEqual(await hubInchargeIds(fakeSupabase({}), null), []));
});

test('HUB-09 · a seller accepting an order alerts the Incharge named on their hub', async () => {
  const order = {
    id: 'o1', code: 'ORD1', status: 'Order Received', stage: 1, route: null, cancelled: false, seller_id: 'f1',
    village: 'Alangudi', district: 'Pudukkottai', pickup_hub_id: 'h1',
    accept_deadline: new Date(Date.now() + 3600e3).toISOString(),
  };
  const db = fakeSupabase({
    'orders:select': { data: [order] }, 'orders:update': { data: { ...order, status: 'Order Accepted', stage: 2 } },
    'order_items:select': { data: [{ id: 'i1', name: 'Tomato', qty: 1, farmer_id: 'f1' }] },
    'hubs:select': { data: [{ id: 'h1', hub_incharge_id: 'a' }] },
    'users:select': { data: [incharge('a', { hub_id: 'main' })] },
  });
  app = await mountRoute('delivery', { supabase: db, user: { id: 'f1', role: 'farmer', fname: 'Ravi' } });
  const res = await app.post('/o1/accept', {});
  assert.equal(res.status, 200, res.text);
  const told = db.callsTo('notifications', 'insert').flatMap((c) => [].concat(c.payload)).map((r) => r.user_id);
  assert.ok(told.includes('a'), 'the named Incharge was not told');
});

describe('HUB-09 · naming an Incharge on the Hubs page', () => {
  const HO = { id: 'ho', role: 'admin', role_key: 'admin', admin_role: 'Head Office' };
  const save = async (current, next, extra = {}) => {
    const db = fakeSupabase({
      'hubs:select': { data: [{ id: 'h1', hub_incharge_id: current }] },
      'hubs:update': { data: [{ id: 'h1', hub_incharge_id: next }] },
      'users:select': { data: [incharge('new')] }, 'users:update': { data: [] }, ...extra,
    });
    app = await mountRoute('hubs', { supabase: db, user: HO });
    return { db, res: await app.patch('/h1', { hub_incharge_id: next }) };
  };
  const writes = (db) => db.callsTo('users', 'update').map((c) => ({ set: c.payload.hub_id, where: c.filters.map((f) => f.slice(0, 3)) }));

  test('fills the new person\'s account only when it is empty', async () => {
    const { db, res } = await save(null, 'new');
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(writes(db), [{ set: 'h1', where: [['eq', 'id', 'new'], ['is', 'hub_id', null]] }]);
  });
  test('releases the person replaced, and only from this hub', async () => {
    const { db } = await save('old', 'new');
    assert.deepEqual(writes(db)[0], { set: null, where: [['eq', 'id', 'old'], ['eq', 'hub_id', 'h1']] });
    assert.equal(writes(db).length, 2);
  });
  test('unassigning releases them too', async () => {
    const { db } = await save('old', null);
    assert.deepEqual(writes(db).map((w) => w.set), [null]);
  });
  test('saving with the same Incharge releases nobody', async () => {
    const { db } = await save('new', 'new');
    assert.deepEqual(writes(db).map((w) => w.set), ['h1']);
  });
  test('a failed release changes nothing, so it can be retried', async () => {
    const { db, res } = await save('old', 'new', { 'users:update': DOWN });
    assert.equal(res.status, 500);
    assert.equal(db.callsTo('hubs', 'update').length, 0);
  });
  test('an edit that does not touch the Incharge touches no account', async () => {
    const db = fakeSupabase({ 'hubs:update': { data: [{ id: 'h1' }] } });
    app = await mountRoute('hubs', { supabase: db, user: HO });
    assert.equal((await app.patch('/h1', { name: 'New name' })).status, 200);
    assert.equal(db.callsTo('users', 'update').length, 0);
  });
});
