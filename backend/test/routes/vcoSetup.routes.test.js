// A VCO's hub and villages decide their list, their alerts and seller cover (VCO-07), and
// the day's collection list is built from the same rule (VCO-09).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { vcoQueueTerms, coversPlace } = require('../../utils/vcoArea');

const HO = { id: 'ho', role: 'admin', admin_role: 'Head Office', fname: 'Devi' };
const AREAS = [{ taluk: 'Kulattur', villages: ['Keeranur'] }];
const VCO = {
  id: 'v1', role: 'admin', role_key: 'vco', admin_role: 'VCO', fname: 'Kumar', status: 'active',
  district: 'Pudukkottai', village_town: 'Alangudi', hub_id: 'h1', service_areas: AREAS,
};
const HUB = { id: 'h1', hub_type: 'taluk', district: 'Pudukkottai', is_active: true };

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
const mount = async (route, d, user) => { app = await mountRoute(route, { supabase: d, user }); };

// ── The shared rule ──────────────────────────────────────────────────────────
test('the queue is the hub, the home village and the service villages in the district', () => {
  assert.deepEqual(vcoQueueTerms(VCO), [
    'village.eq."Alangudi"',
    'pickup_hub_id.eq.h1',
    'and(district.eq."Pudukkottai",or(village.ilike."Keeranur"))',
  ]);
  assert.deepEqual(vcoQueueTerms({}), [], 'a blank VCO must not match blank villages');
  const odd = vcoQueueTerms({ service_villages: ['A"),x.eq.(1%'] })[0];
  assert.equal(odd, 'or(village.ilike."A),x.eq.(1")', 'a name cannot close its quotes or act as a wildcard');
});

test('covering a place names how, and never crosses districts by name alone', () => {
  const at = (o) => coversPlace(VCO, { district: 'Pudukkottai', ...o });
  assert.equal(at({ village: 'alangudi' }), 'village');
  assert.equal(at({ village: 'KEERANUR' }), 'area');
  assert.equal(at({ village: 'Other', hubId: 'h1' }), 'hub');
  assert.equal(at({ village: 'Other' }), null);
  assert.equal(at({ village: 'Keeranur', district: 'Salem' }), null);
});

// ── Creating and editing a VCO ───────────────────────────────────────────────
const BODY = {
  fname: 'F', phone: '9100000123', password: 'secret123', gender: 'Male', state: 'Tamil Nadu',
  district: 'Pudukkottai', pincode: '622001', aadhar: '123412341234', village_town: 'Alangudi', emp_id: 'E7',
};
const createDb = (hub) => fakeSupabase({
  'employees:select': { data: [{ emp_id: 'E7', designation: 'Field Associate', status: 'active', approval_status: 'approved' }] },
  'users:select': { data: [] },
  'users:insert': { data: [{ id: 'u', login_id: 'E7', admin_role: 'VCO' }] },
  'hubs:select': { data: hub ? [hub] : [] },
});

test('a VCO login needs a working taluk hub and a village', async () => {
  for (const [hub, body, why] of [
    [HUB, { service_areas: AREAS }, /Choose the hub/],
    [null, { hub_id: 'x', service_areas: AREAS }, /does not exist/],
    [{ ...HUB, hub_type: 'main' }, { hub_id: 'h1', service_areas: AREAS }, /taluk hub/],
    [{ ...HUB, is_active: false }, { hub_id: 'h1', service_areas: AREAS }, /switched off/],
    [{ ...HUB, district: 'Salem' }, { hub_id: 'h1', service_areas: AREAS }, /another district/],
    [HUB, { hub_id: 'h1' }, /list/],
    [HUB, { hub_id: 'h1', service_areas: [{ taluk: 'Kulattur', villages: [' '] }] }, /at least one village/],
  ]) {
    const d = createDb(hub);
    await mount('auth', d, HO);
    const res = await app.post('/create-staff', { ...BODY, ...body });
    assert.equal(res.status, 400);
    assert.match(res.body.error, why);
    assert.equal(d.callsTo('users', 'insert').length, 0);
    await app.close();
    app = null;
  }
  const d = createDb(HUB);
  await mount('auth', d, HO);
  assert.equal((await app.post('/create-staff', { ...BODY, hub_id: 'h1', service_areas: AREAS })).status, 201);
  const row = d.callsTo('users', 'insert')[0].payload;
  assert.equal(row.hub_id, 'h1');
  assert.deepEqual(row.service_areas, AREAS);
});

const editDb = (cur, hub = HUB) => fakeSupabase({
  'users:select': { data: [cur] }, 'users:update': { data: [cur] }, 'hubs:select': { data: [hub] },
});

test('an edit cannot take a VCO\'s hub or villages away', async () => {
  const d = editDb(VCO);
  await mount('users', d, HO);
  assert.equal((await app.patch('/v1', { hub_id: null })).status, 400);
  assert.equal((await app.patch('/v1', { service_areas: [] })).status, 400);
  assert.equal(d.callsTo('users', 'update').length, 0);
});

test('a VCO not set up yet can still have other details fixed', async () => {
  await mount('users', editDb({ ...VCO, hub_id: 'main', service_areas: [] }, { ...HUB, id: 'main', hub_type: 'main' }), HO);
  assert.equal((await app.patch('/v1', { fname: 'K', hub_id: 'main' })).status, 200);
});

test('a VCO cannot widen their own list', async () => {
  const d = editDb(VCO);
  await mount('auth', d, VCO);
  await app.patch('/me', { email: 'a@b.co', service_areas: [{ taluk: 'X', villages: ['Everywhere'] }] });
  assert.ok(d.callsTo('users', 'update').every((c) => !('service_areas' in c.payload)));
});

test('the user list says what a VCO is missing', async () => {
  const d = fakeSupabase({
    'users:select': { data: [VCO, { ...VCO, id: 'v2', hub_id: 'main', service_areas: [] }, { id: 'f', role: 'farmer' }] },
    'hubs:select': { data: [{ id: 'h1' }] }, // the filtered read: active taluk hubs only
  });
  await mount('users', d, HO);
  const { users } = (await app.get('/')).body;
  assert.deepEqual(users.map((u) => u.setup_missing), [[], ['hub', 'area'], undefined]);
});

// ── The day's list ───────────────────────────────────────────────────────────
const o = (id, extra) => ({
  id, code: id.toUpperCase(), status: 'Packed', stage: 3, route: 'direct', cancelled: false,
  village: 'Alangudi', district: 'Pudukkottai', seller_id: 's1', seller_name: 'Ravi', created_at: '2026-12-30T01:00:00Z', ...extra,
});
const fieldDb = (orders, more = {}) => fakeSupabase({
  'orders:select': { data: orders },
  'order_items:select': { data: orders.map((x) => ({ id: 'i' + x.id, order_id: x.id, farmer_id: x.seller_id || 's9' })) },
  'users:select': { data: [{ id: 's1', fname: 'Ravi', business_name: 'Ravi Farm', phone: '900', village_town: 'Alangudi' }] },
  ...more,
});

test('one stop per seller, villages with something ready first', async () => {
  const d = fieldDb([
    o('a', { village: 'Keeranur', seller_id: 's2', status: 'Order Accepted', created_at: '2026-12-01T01:00:00Z' }),
    o('b'),
    o('c', { status: 'Order Accepted' }),
    o('d', { village: 'Keeranur', seller_id: 's3', created_at: '2026-12-31T01:00:00Z', collection_attempts: 2 }),
    o('e', { route: 'split' }),
  ]);
  await mount('dashboard', d, VCO);
  const res = await app.get('/field');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body.schedule;
  assert.equal(s.ready, 2);
  assert.equal(s.coming, 2);
  assert.deepEqual(s.stops.map((x) => [x.village, x.orders.map((y) => y.code).join()]), [
    ['Alangudi', 'B,C'], ['Keeranur', 'D'], ['Keeranur', 'A'],
  ]);
  assert.equal(s.stops[0].name, 'Ravi Farm');
  assert.equal(s.stops[0].contact.phone, '+91 900');
  assert.equal(s.stops[1].orders[0].attempts, 2);
  assert.ok(!res.body.placeholders.includes('todays_schedule'));
});

test('an unreadable list is null, never "nothing to collect"', async () => {
  mute = muteConsoleError();
  await mount('dashboard', fieldDb([o('a')], { 'order_items:select': { error: { message: 'down' } } }), VCO);
  const res = await app.get('/field');
  assert.equal(res.status, 200);
  assert.equal(res.body.schedule, null);
});
