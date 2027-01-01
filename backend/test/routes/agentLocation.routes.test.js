// Positions: sent only while carrying a parcel, and not believed once old (AGT-08).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute, muteConsoleError } = require('../helpers/app');
const { recentPosition } = require('../../utils/agentPosition');

const AGENT = { id: 'a1', role: 'admin', admin_role: 'Delivery Agent', fname: 'Suresh', district: 'Pudukkottai' };
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();

let app = null;
let mute = null;
afterEach(async () => {
  if (mute) { mute.restore(); mute = null; }
  if (app) { await app.close(); app = null; }
});
async function mount(route, tables, user = AGENT) {
  const d = fakeSupabase(tables);
  app = await mountRoute(route, { supabase: d, user });
  return d;
}

test('an old or undated position is not a position', () => {
  const at = { agent_lat: '10.1', agent_lng: '78.2' };
  assert.deepEqual(recentPosition({ ...at, agent_loc_at: ago(5) }, 15), { lat: 10.1, lng: 78.2 });
  assert.equal(recentPosition({ ...at, agent_loc_at: ago(20) }, 15), null);
  assert.equal(recentPosition({ ...at, agent_loc_at: null }, 15), null);
  assert.equal(recentPosition({ ...at, agent_loc_at: 'bad' }, 15), null);
  assert.equal(recentPosition(null), null);
});

test('a position is saved while a parcel is on the road', async () => {
  const d = await mount('auth', { 'orders:select': { data: [{ id: 'o1' }] }, 'users:update': { data: [] } });
  const res = await app.post('/location', { lat: 10.1, lng: 78.2 });
  assert.equal(res.status, 200);
  assert.equal(res.body.keep, true);
  const [w] = d.callsTo('users', 'update');
  assert.equal(w.payload.agent_lat, 10.1);
  assert.ok(w.payload.agent_loc_at);
});

test('with no parcel nothing is saved and the phone is told to stop', async () => {
  const d = await mount('auth', { 'orders:select': { data: [] } });
  const res = await app.post('/location', { lat: 10.1, lng: 78.2 });
  assert.equal(res.body.keep, false);
  assert.equal(d.callsTo('users', 'update').length, 0);
});

test('asking without a position saves nothing; bad ones and other roles are refused', async () => {
  const d = await mount('auth', { 'orders:select': { data: [{ id: 'o1' }] } });
  assert.equal((await app.post('/location', {})).body.keep, true);
  assert.equal((await app.post('/location', { lat: 95, lng: 1 })).status, 400);
  assert.equal((await app.post('/location', { lat: 1 })).status, 400);
  assert.equal(d.callsTo('users', 'update').length, 0);
  await app.close();
  await mount('auth', {}, { id: 'c', role: 'consumer' });
  assert.equal((await app.post('/location', { lat: 1, lng: 1 })).body.keep, false);
});

test('a failed read is an error, never "stop"', async () => {
  mute = muteConsoleError();
  await mount('auth', { 'orders:select': { error: { message: 'down' } } });
  const res = await app.post('/location', { lat: 1, lng: 1 });
  assert.equal(res.status, 500);
  assert.ok(!('keep' in res.body));
});

test('a customer sees the agent only on the road, and only when recent', async () => {
  for (const [status, min, shown] of [['Out for Delivery', 2, true], ['Out for Delivery', 40, false], ['Delivered', 2, false]]) {
    await mount('delivery', {
      'orders:select': { data: [{ id: 'o1', consumer_id: 'c1', status, stage: 6, route: 'direct', agent_id: 'a1' }] },
      'users:select': { data: [{ agent_lat: 10.1, agent_lng: 78.2, agent_loc_at: ago(min) }] },
      'order_history:select': { data: [] },
    }, { id: 'c1', role: 'consumer' });
    const res = await app.get('/o1/track');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(!!res.body.agentLoc, shown, `${status} ${min} min`);
    await app.close();
    app = null;
  }
});
