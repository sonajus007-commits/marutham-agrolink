// SEL-05: a seller must not be approved without anyone knowing that no VCO collects there.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { coverageFor } = require('../../utils/sellerCoverage');

let app, mute;
beforeEach(() => { mute = muteConsoleError(); });
afterEach(async () => { mute.restore(); if (app) { await app.close(); app = null; } });

const HO = { id: 'ho', role: 'admin', admin_role: 'Head Office', fname: 'HO', district: 'Chennai', state: 'Tamil Nadu' };
const place = (o = {}) => ({ state: 'Tamil Nadu', district: 'Pudukkottai', taluk: 'Aranthangi', village_town: 'Aranthangi', ...o });
const seller = (o = {}) => ({ id: 's1', role: 'farmer', fname: 'Ravi', status: 'active', approval_status: 'pending_review', ...place(), ...o });
const vco = (o = {}) => ({ id: 'v1', role: 'admin', admin_role: 'VCO', status: 'active', fname: 'Mani', lname: 'K', district: 'Pudukkottai', village_town: 'Alangudi', hub_id: null, ...o });
const hub = (o = {}) => ({ id: 'h1', name: 'Aranthangi Hub', hub_type: 'taluk', state: 'Tamil Nadu', district: 'Pudukkottai', taluk: 'Aranthangi', ...o });

const makeDb = ({ sellers = [seller()], vcos = [], hubs = [], extra = {} } = {}) => fakeSupabase({
  'users:select': { data: [...sellers, ...vcos] },
  'users:update': { data: [{ ...sellers[0], approval_status: 'approved' }] },
  'hubs:select': { data: hubs },
  'user_status_history:insert': { data: [] },
  'notifications:insert': { data: [] },
  ...extra,
});
const check = async (s, vcos, hubs = []) =>
  (await coverageFor(makeDb({ sellers: [], vcos, hubs }), [s])).get(s.id);

describe('coverage follows the VCO queue rule', () => {
  test('a VCO of the same village covers the seller', async () => {
    const c = await check(seller(), [vco({ village_town: 'Aranthangi' })]);
    assert.equal(c.served, true);
    assert.deepEqual(c.vcos, [{ id: 'v1', name: 'Mani K', via: 'village' }]);
  });

  test('a VCO with only the legacy vco_city still counts', async () => {
    const c = await check(seller(), [vco({ village_town: null, vco_city: 'Aranthangi' })]);
    assert.equal(c.served, true);
  });

  test("a VCO of the seller's hub covers a village they do not live in", async () => {
    const c = await check(seller(), [vco({ hub_id: 'h1' })], [hub()]);
    assert.equal(c.vcos[0].via, 'hub');
    assert.deepEqual(c.hub, { id: 'h1', name: 'Aranthangi Hub' });
  });

  test('a VCO elsewhere in the district does not, but is counted', async () => {
    const c = await check(seller(), [vco()], [hub()]);
    assert.equal(c.served, false);
    assert.equal(c.district_vcos, 1);
  });

  test('a service village covers the seller, as it does in the queue', async () => {
    const c = await check(seller(), [vco({ service_areas: [{ taluk: 'Aranthangi', villages: ['aranthangi'] }] })]);
    assert.equal(c.vcos[0].via, 'area');
  });

  test('the same village name in another district does not', async () => {
    const c = await check(seller(), [vco({ district: 'Salem', village_town: 'Aranthangi' })]);
    assert.equal(c.served, false);
  });

  test('a blank village never matches a blank VCO', async () => {
    const c = await check(seller({ village_town: null, taluk: null }), [vco({ village_town: null })]);
    assert.equal(c.served, false);
  });

  test('a taluk with two offices uses the oldest, as orders do', async () => {
    const c = await check(seller(), [vco({ hub_id: 'h2' })], [hub(), hub({ id: 'h2', name: 'Second' })]);
    assert.equal(c.hub.id, 'h1');
    assert.equal(c.served, false);
  });

  test('inactive and removed VCOs do not count', async () => {
    const c = await check(seller(), [
      vco({ village_town: 'Aranthangi', status: 'blocked' }),
      vco({ id: 'v2', village_town: 'Aranthangi', deleted_at: '2026-01-01' }),
    ]);
    assert.equal(c.served, false);
  });
});

describe('the registrations routes', () => {
  test('the list and the detail both carry coverage', async () => {
    app = await mountRoute('registrations', { supabase: makeDb({ hubs: [hub()] }), user: HO });
    const list = await app.get('/?status=all');
    const row = list.body.registrations.find((r) => r.id === 's1');
    assert.equal(row.coverage.served, false);
    const one = await app.get('/s1');
    assert.equal(one.body.registration.coverage.served, false);
  });

  test('approving an uncovered seller works and is recorded', async () => {
    const db = makeDb();
    app = await mountRoute('registrations', { supabase: db, user: HO });
    const res = await app.post('/s1/approve', {});
    assert.equal(res.status, 200);
    assert.equal(res.body.coverage.served, false);
    assert.match(db.callsTo('user_status_history', 'insert')[0].payload.reason, /no VCO covers/);
  });

  test('approving a covered seller leaves no such note', async () => {
    const db = makeDb({ vcos: [vco({ village_town: 'Aranthangi' })] });
    app = await mountRoute('registrations', { supabase: db, user: HO });
    await app.post('/s1/approve', {});
    assert.doesNotMatch(db.callsTo('user_status_history', 'insert')[0].payload.reason, /VCO/);
  });

  test('a failed check reads as "not checked", never as covered, and blocks nothing', async () => {
    const db = makeDb({ extra: { 'hubs:select': { error: { message: 'boom' } } } });
    app = await mountRoute('registrations', { supabase: db, user: HO });
    const one = await app.get('/s1');
    assert.equal(one.status, 200);
    assert.equal(one.body.registration.coverage, null);
    const res = await app.post('/s1/approve', {});
    assert.equal(res.status, 200);
    assert.match(db.callsTo('user_status_history', 'insert')[0].payload.reason, /could not be checked/);
  });
});
