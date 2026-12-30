// VCO-02 + AGT-05 · field staff were sent to collect parcels with no name, phone or place.
// Half of these pin who must NOT be given a contact: phone numbers go only to the person
// whose own step needs them.
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { attachFieldContacts } = require('../../utils/fieldContacts');

let app, mute;
beforeEach(() => { mute = muteConsoleError(); });
afterEach(async () => { mute.restore(); if (app) { await app.close(); app = null; } });

const staff = (id, admin_role, o = {}) => ({
  id, role: 'admin', admin_role, status: 'active', deleted_at: null, fname: id, lname: null,
  phone: `98-${id}`, country_code: '+91', district: 'Pudukkottai', village_town: null, ...o,
});
const VCO = staff('vco', 'VCO', { village_town: 'Perumanadu' });
const AGENT = staff('agent', 'Delivery Agent');
const INCHARGE = staff('inch', 'Hub Incharge');
const SELLER = { id: 'f1', role: 'farmer', fname: 'Murugan', lname: 'S', phone: '98-f1', country_code: '+91', village_town: 'Perumanadu', district: 'Pudukkottai', farm_lat: '10.4', farm_lng: '78.8' };
const HUB = { id: 'h1', name: 'Hub1', lat: null, lng: null, hub_incharge_id: 'inch', village_town: 'Pudukkottai', district: 'Pudukkottai' };

const order = (o = {}) => ({
  id: 'o1', code: 'ORD1', status: 'Packed', route: null, cancelled: false, seller_id: null,
  district: 'Pudukkottai', village: 'Perumanadu', agent_id: null, collection_agent_id: null,
  agent_assigned_by: null, collection_assigned_by: null, delivery_hub_id: 'h1',
  verified_lat: null, verified_lng: null, ...o,
});
const dbWith = (o, extra = {}) => fakeSupabase({
  'orders:select': { data: [o] },
  'order_items:select': { data: [{ id: 'l1', order_id: 'o1', farmer_id: 'f1' }] },
  'users:select': { data: [SELLER, VCO, AGENT, INCHARGE] },
  'hubs:select': { data: [HUB] },
  ...extra,
});
const contacts = async (user, o, extra) => {
  const row = order(o);
  await attachFieldContacts(dbWith(row, extra), user, [row]);
  return row.contacts;
};
const direct = { status: 'VCO Verified', route: 'direct', agent_id: 'agent', agent_assigned_by: 'vco' };
const toHub = { status: 'VCO Verified', route: 'hub', collection_agent_id: 'agent', collection_assigned_by: 'vco' };

describe('VCO-02 · the VCO sees the seller', () => {
  test('name, phone, address and farm pin', async () => {
    const [s, ...rest] = (await contacts(VCO, {})).sellers;
    assert.equal(rest.length, 0);
    assert.deepEqual([s.name, s.phone, s.address.village_town, s.lat, s.lng], ['Murugan S', '+91 98-f1', 'Perumanadu', 10.4, 78.8]);
  });
  test('a shop goes by its business name', async () => {
    const c = await contacts(VCO, {}, { 'users:select': { data: [{ ...SELLER, business_name: 'Ravi Stores' }, VCO] } });
    assert.equal(c.sellers[0].name, 'Ravi Stores');
  });
  test('a split parcel uses the seller it names', async () => {
    assert.equal((await contacts(VCO, { seller_id: 'f1' }, { 'order_items:select': { data: [] } })).sellers.length, 1);
  });
  test('nothing once the parcel has moved on', async () => {
    for (const status of ['At Hub', 'Out for Delivery', 'Delivered']) assert.equal(await contacts(VCO, { status }), undefined, status);
    assert.equal(await contacts(VCO, { cancelled: true }), undefined);
  });
});

describe('AGT-05 · the agent sees who to collect from', () => {
  test('the VCO who named them, where it was verified', async () => {
    const c = await contacts(AGENT, { ...direct, verified_lat: 10.5, verified_lng: 78.9 });
    assert.deepEqual([c.pickup.kind, c.pickup.name, c.pickup.phone, c.pickup.lat, c.pickup.address.village_town], ['vco', 'vco', '+91 98-vco', 10.5, 'Perumanadu']);
  });
  test('never the seller\'s contact', async () => {
    for (const o of [direct, toHub]) {
      const c = await contacts(AGENT, o);
      assert.equal(c.sellers, undefined);
      assert.doesNotMatch(JSON.stringify(c), /98-f1/);
    }
  });
  test('carrying to the hub: the VCO, and the hub with its Incharge\'s phone', async () => {
    const c = await contacts(AGENT, toHub);
    assert.equal(c.pickup.kind, 'vco');
    assert.deepEqual([c.drop_hub.name, c.drop_hub.phone], ['Hub1', '+91 98-inch']);
  });
  test('last mile: the hub', async () => {
    const c = await contacts(AGENT, { status: 'At Hub', route: 'hub', agent_id: 'agent', agent_assigned_by: 'inch' });
    assert.deepEqual([c.pickup.kind, c.pickup.name, c.drop_hub], ['hub', 'Hub1', undefined]);
  });
  test('an open-pool parcel names the village\'s VCO, but only when there is exactly one', async () => {
    const open = { status: 'VCO Verified', route: 'direct' };
    assert.equal((await contacts(AGENT, open)).pickup.name, 'vco');
    const two = await contacts(AGENT, open, { 'users:select': { data: [VCO, { ...VCO, id: 'vco2' }] } });
    assert.deepEqual([two.pickup.name, two.pickup.phone, two.pickup.address.village_town], [null, null, 'Perumanadu']);
  });
  test('no VCO in the village: the one at the seller\'s hub', async () => {
    const atHub = { ...VCO, village_town: 'Alangudi', hub_id: 'h-pick' };
    const open = { status: 'VCO Verified', route: 'direct', pickup_hub_id: 'h-pick' };
    assert.equal((await contacts(AGENT, open, { 'users:select': { data: [atHub] } })).pickup.name, 'vco');
    assert.equal((await contacts(AGENT, open, { 'users:select': { data: [atHub, { ...atHub, id: 'vco2' }] } })).pickup.name, null);
  });
  test('re-assigned by the office: still the village\'s VCO, who has the parcel', async () => {
    assert.equal((await contacts(AGENT, { ...direct, agent_assigned_by: 'inch' })).pickup.name, 'vco');
  });
  test('nothing for a parcel named to another agent', async () => {
    for (const o of [direct, toHub]) assert.equal(await contacts({ ...AGENT, id: 'other' }, o), undefined);
  });
  test('a VCO carrying their own parcel is not told to collect it from themselves', async () => {
    const c = await contacts(VCO, { ...direct, agent_id: 'vco' });
    assert.equal(c.pickup, null);
    assert.equal(c.sellers.length, 1);
  });
});

describe('contacts in the API', () => {
  test('the list and the detail both carry them', async () => {
    app = await mountRoute('orders', { supabase: dbWith(order(direct)), user: AGENT });
    assert.equal((await app.get('/')).body.orders[0].contacts.pickup.name, 'vco');
    assert.equal((await app.get('/o1')).body.order.contacts.pickup.name, 'vco');
  });
  test('a failed lookup still returns the work, marked as not loaded', async () => {
    app = await mountRoute('orders', { supabase: dbWith(order(toHub), { 'hubs:select': { error: { message: 'down' } } }), user: AGENT });
    const res = await app.get('/');
    assert.equal(res.status, 200);
    assert.equal(res.body.orders[0].contacts, null);
  });
  test('customers, sellers and office staff get none', async () => {
    for (const user of [{ id: 'c1', role: 'consumer' }, { id: 'f1', role: 'farmer' }, INCHARGE, staff('ho', 'Head Office', { role_key: 'admin' })]) {
      app = await mountRoute('orders', { supabase: dbWith(order({ consumer_id: 'c1' })), user });
      const res = await app.get('/');
      assert.equal(res.status, 200, user.id);
      assert.equal(res.body.orders[0].contacts, undefined, user.id);
      await app.close();
    }
  });
});
