// POST /orders/:id/scan — proof-of-delivery location capture (phase 1 of geolocation).
// Server closed in afterEach, never inline: a failing assertion would otherwise leak
// the listener and hang `node --test` (see project_route_tests).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { fakeSupabase } = require('../helpers/fakeSupabase');
const { mountRoute } = require('../helpers/app');

const AGENT = { id: 'a1', role: 'admin', admin_role: 'Delivery Agent', fname: 'Agent' };
const CONSUMER = { id: 'c1', role: 'consumer', fname: 'Cust' };

// A direct-route order one scan away from Delivered (stage 6 → 7).
function outForDelivery(extra = {}) {
  return {
    id: 'o1',
    code: 'ORD1',
    stage: 6,
    status: 'Out for Delivery',
    route: 'direct',
    cancelled: false,
    pay_method: 'UPI',
    ...extra,
  };
}

function dbFor(order) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'orders:update': { data: { id: 'o1', status: 'Delivered' } },
  });
}

let app = null;
afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
});

test('scan to Delivered stores the delivery coordinates', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Delivered');
  assert.equal(update.delivered_lat, 10.5);
  assert.equal(update.delivered_lng, 78.8);
  assert.ok(update.delivered_at, 'delivered_at is still set');
});

test('delivery without coordinates still succeeds and writes no lat/lng', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Delivered');
  assert.ok(update.delivered_at);
  assert.ok(!('delivered_lat' in update), 'no lat when none was sent');
  assert.ok(!('delivered_lng' in update), 'no lng when none was sent');
});

test('malformed coordinates are a 400, and nothing is written', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 999, lng: 78.8 });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('coordinates on a non-final scan are ignored (only stored on delivery)', async () => {
  // stage 3 (Picked Up) → 4 (Out for Delivery): not the Delivered transition.
  const db = dbFor(outForDelivery({ stage: 5, status: 'Picked Up' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.notEqual(update.status, 'Delivered');
  assert.ok(!('delivered_lat' in update), 'lat is not written before delivery');
});

test('a consumer cannot scan', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8 });
  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── Geofencing ────────────────────────────────────────────────────────────────
// The order carries a pinned delivery address; delivery compares the agent's fix
// to it and stores the distance, flagging deliveries beyond the geofence radius.
const PINNED = { delivery_address: { village_town: 'Illupur', lat: 10.5, lng: 78.8 } };

test('a delivery near the pin stores a small distance and adds no off-site note', async () => {
  const db = dbFor(outForDelivery(PINNED));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  // ~110 m north of the pin — inside the 500 m geofence.
  const res = await app.post('/o1/scan', { lat: 10.501, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.ok(update.delivery_distance_m < 500, `near delivery, got ${update.delivery_distance_m}`);
  const notes = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(!notes.includes('Off-site delivery'), 'no off-site note within the geofence');
});

test('a delivery far from the pin stores the distance and flags it off-site', async () => {
  const db = dbFor(outForDelivery(PINNED));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  // ~1.1 km north of the pin — outside the geofence.
  const res = await app.post('/o1/scan', { lat: 10.51, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.ok(update.delivery_distance_m > 500, `far delivery, got ${update.delivery_distance_m}`);
  const notes = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(notes.includes('Off-site delivery'), 'an off-site note is added beyond the geofence');
});

test('a delivery on an order with no pinned address stores no distance', async () => {
  const db = dbFor(outForDelivery()); // no delivery_address
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.ok(!('delivery_distance_m' in update), 'nothing to compare against → no distance');
});

// ── Soft delivery OTP (migration 052) ────────────────────────────────────────────
// A matching code confirms; a wrong code stops; a blank code still delivers (never
// blocked) but is recorded unverified. Legacy orders (no code) verify to unverified.

test('a matching delivery code confirms the delivery and notes it OTP-verified', async () => {
  const db = dbFor(outForDelivery({ delivery_code: '4821' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { delivery_code: '4821' });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'Delivered');
  const notes = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(notes.includes('OTP verified'), 'the timeline records an OTP-verified delivery');
});

test('a WRONG delivery code stops the delivery (400) and writes nothing', async () => {
  const db = dbFor(outForDelivery({ delivery_code: '4821' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { delivery_code: '0000' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /does not match/i);
  assert.equal(db.callsTo('orders', 'update').length, 0, 'a wrong code never advances the order');
});

test('no code and no photo: the delivery is refused and the client is sent to the Deliver screen', async () => {
  const db = dbFor(outForDelivery({ delivery_code: '4821' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {}); // what the scan box sends

  assert.equal(res.status, 400);
  assert.equal(res.body.needs, 'deliver');
  assert.equal(res.body.order_id, 'o1');
  assert.equal(db.callsTo('orders', 'update').length, 0, 'nothing is delivered, and no cash is booked');
});

test('a proof photo stands in for the code, and the timeline says so', async () => {
  const db = dbFor(outForDelivery({ delivery_code: '4821' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { proof_photo: 'data:image/jpeg;base64,AAAA' });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'Delivered');
  const history = db.callsTo('order_history', 'insert').map((c) => c.payload);
  const note = history.find((h) => h.label === 'Not OTP-verified');
  assert.ok(note, 'an unverified close is visible in the timeline');
  assert.match(note.note, /no location/, 'a missing GPS fix is on the record');
});

test('a photo in the wrong shape does not count as proof', async () => {
  const db = dbFor(outForDelivery({ delivery_code: '4821' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { proof_photo: 'not-a-photo' });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a legacy order with no code delivers, recorded as not OTP-verified', async () => {
  const db = dbFor(outForDelivery()); // no delivery_code at all
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { delivery_code: '4821' });

  assert.equal(res.status, 200);
  const notes = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(notes.includes('Not OTP-verified'), 'no stored code ⇒ nothing to verify against');
});

// ── VCO verify location ─────────────────────────────────────────────────────────
// Verifying a Packed order (stage 3 → VCO Verified) stamps the VCO's location.
const VCO = { id: 'v1', role: 'admin', admin_role: 'VCO', fname: 'Vco' };

function packaged() {
  return { id: 'o1', code: 'ORD1', stage: 3, status: 'Packed', cancelled: false, pay_method: 'UPI' };
}

test('VCO verify stores the collection location as verified_lat/lng', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8, route: 'direct' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'VCO Verified');
  assert.equal(update.verified_lat, 10.5);
  assert.equal(update.verified_lng, 78.8);
});

test('VCO verify without a location still succeeds and stores no coordinates', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.ok(!('verified_lat' in update), 'no lat when none was sent');
});

// ── Proximity-verified collection ───────────────────────────────────────────────
// The verify fix is compared to the seller's farm pin. Beyond 2 km → an advisory
// 'Off-site verification' note. Never a gate: every case below still verifies.
const FARM = { id: 'f1', farm_lat: 10.5, farm_lng: 78.8 };

// Every line must be weighed to verify, so these orders carry one line, sent weighed.
const LINE = { id: 'i1', name: 'Tomato', qty: 5, order_id: 'o1', farmer_id: 'f1' };
const WEIGHED = [{ id: 'i1', verified_qty: 5 }];

function verifyDb({ order = packaged(), farmer = FARM, items = [LINE], extra = {} } = {}) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
    'order_items:select': { data: items },
    'users:select': { data: farmer ? [farmer] : [] },
    ...extra,
  });
}

const offSiteNotes = (db) =>
  db.callsTo('order_history', 'insert').filter((c) => c.payload.label === 'Off-site verification');

test('a VCO verifying at the farm adds no off-site note', async () => {
  const db = verifyDb();
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { lat: 10.501, lng: 78.8, route: 'direct', items: WEIGHED }); // ~110 m

  assert.equal(res.status, 200);
  assert.equal(offSiteNotes(db).length, 0);
});

test('a VCO verifying far from the farm is flagged — and the verify still stands', async () => {
  const db = verifyDb();
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { lat: 10.55, lng: 78.8, route: 'direct', items: WEIGHED }); // ~5.6 km

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'VCO Verified');
  const notes = offSiteNotes(db);
  assert.equal(notes.length, 1);
  assert.match(notes[0].payload.note, /~5\.6 km from the farm pin/);
});

test('a farm pin stored as numeric strings is still compared', async () => {
  const db = verifyDb({ farmer: { id: 'f1', farm_lat: '10.5', farm_lng: '78.8' } });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  await app.post('/o1/scan', { lat: 10.55, lng: 78.8, route: 'direct', items: WEIGHED });

  assert.equal(offSiteNotes(db).length, 1);
});

test('a split child uses its own seller_id, not the items', async () => {
  const db = verifyDb({ order: { ...packaged(), seller_id: 'f1' }, items: [] });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  await app.post('/o1/scan', { lat: 10.55, lng: 78.8, route: 'direct', items: WEIGHED });

  assert.equal(offSiteNotes(db).length, 1);
  // The one order_items read is the weighed-quantity check, not a farm lookup.
  assert.equal(db.callsTo('order_items', 'select').length, 1);
});

test('fail-open: a farmer with no pin is never flagged', async () => {
  const db = verifyDb({ farmer: { id: 'f1', farm_lat: null, farm_lng: null } });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { lat: 10.55, lng: 78.8, route: 'direct', items: WEIGHED });

  assert.equal(res.status, 200);
  assert.equal(offSiteNotes(db).length, 0);
});

test('fail-open: a verify with no device fix does not even look up the farm', async () => {
  const db = verifyDb();
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', items: WEIGHED });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('users', 'select').length, 0);
  assert.equal(offSiteNotes(db).length, 0);
});

test('fail-open: a failed farm read still verifies (200) and adds no note', async () => {
  const db = verifyDb({ extra: { 'users:select': { error: { message: 'boom' } } } });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { lat: 10.55, lng: 78.8, route: 'direct', items: WEIGHED });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'VCO Verified');
  assert.equal(offSiteNotes(db).length, 0);
});

// A VCO flagged can_deliver runs the goods to the consumer themselves — so the
// verifying VCO may assign the order to their own id (Part 5). The agent lookup must
// accept a can_deliver VCO, not only a Delivery Agent.
test('VCO verify can assign a can_deliver VCO (deliver it myself) as the agent', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
    'users:select': {
      data: [
        { id: 'v1', role: 'admin', admin_role: 'VCO', can_deliver: true,
          fname: 'Vco', lname: '', phone: '900', agent_vehicle: null, deleted_at: null },
      ],
    },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', agent_id: 'v1' });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.agent_id, 'v1');
});

// A plain VCO (no can_deliver flag) still cannot be handed a delivery.
test('VCO verify rejects a VCO without can_deliver as the agent', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'users:select': {
      data: [
        { id: 'v2', role: 'admin', admin_role: 'VCO', can_deliver: false,
          fname: 'Plain', deleted_at: null },
      ],
    },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', agent_id: 'v2' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /cannot take deliveries/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── The hub lane ────────────────────────────────────────────────────────────────
// The hub map is  … VCO Verified(2) → In Transit(3) → At Hub(4) → Picked Up(5) →
// Out for Delivery(6) → Delivered(7). Note 'Picked Up' sits AFTER 'At Hub' here and
// at 3 on the direct map, so stage NUMBERS are not comparable across routes — the
// scan branches key off the status for exactly that reason.
const HUB = { id: 'h1', role: 'admin', admin_role: 'Hub Incharge', fname: 'Hub' };

function inTransit() {
  return { id: 'o1', code: 'ORD1', stage: 5, status: 'In Transit', route: 'hub', cancelled: false, pay_method: 'UPI' };
}

function atHub(extra = {}) {
  return { id: 'o1', code: 'ORD1', stage: 6, status: 'At Hub', route: 'hub', cancelled: false, pay_method: 'UPI', ...extra };
}

test('the Hub Incharge accepts an In Transit order into the hub', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [inTransit()] },
    'order_items:select': { data: [{ id: 'i1' }] },
    'orders:update': { data: { id: 'o1', status: 'At Hub' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: HUB });
  const res = await app.post('/o1/scan', { hub_check: { items: 1, condition: 'good' } });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'At Hub');
});

// Accepting a parcel into a hub is a custody claim. An agent must not be able to
// book an order into a hub they are not standing in.
test('a Delivery Agent cannot accept an order into the hub', async () => {
  const db = fakeSupabase({ 'orders:select': { data: [inTransit()] } });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 403);
  assert.match(res.body.error, /Hub Incharge/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('hub pickup stores the hub location as dispatched_lat/lng', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [atHub()] },
    'orders:update': { data: { id: 'o1', status: 'Picked Up' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8 });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Picked Up');
  assert.equal(update.dispatched_lat, 10.5);
  assert.equal(update.dispatched_lng, 78.8);
});

test('hub pickup without a location still succeeds and stores no coordinates', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [atHub()] },
    'orders:update': { data: { id: 'o1', status: 'Picked Up' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.ok(!('dispatched_lat' in update), 'no lat when none was sent');
});

// The Hub Incharge names the agent via POST /assign, which does not move the status.
// Another agent walking past must not be able to take the parcel off them.
test('an agent cannot pick up an order assigned to a different agent', async () => {
  const db = fakeSupabase({ 'orders:select': { data: [atHub({ agent_id: 'someone-else' })] } });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// A hub-bound parcel is a bulk movement to the hub; the last mile is assigned later.
// Claiming the scanner as its agent here would put the wrong name on the order.
test('a hub-routed order leaving the village does not claim the scanner as its agent', async () => {
  const verified = {
    id: 'o1', code: 'ORD1', stage: 4, status: 'VCO Verified', route: 'hub',
    cancelled: false, pay_method: 'UPI',
  };
  const db = fakeSupabase({
    'orders:select': { data: [verified] },
    'orders:update': { data: { id: 'o1', status: 'In Transit' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'In Transit');
  assert.ok(!('agent_id' in update), 'the hub assigns the agent, not this scan');
});

// ── from_stage: the guard that makes a DELAYED scan safe ────────────────────────
// A scan means "advance one from wherever this order is now", so a write parked
// offline and replayed later does not repeat the intended transition — it performs
// whichever one the order happens to be sitting on. `from_stage` states the stage the
// user was looking at, and the server refuses (409) if the order has moved. The
// offline queue drops a 4xx rather than retrying, so a superseded write dies here.

test('from_stage matching the order stage proceeds normally', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { from_stage: 6 });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.status, 'Delivered');
});

test('a scan with no from_stage still works — the guard is opt-in', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 200);
});

test('a stale from_stage is refused with 409 and writes nothing', async () => {
  // Queued while the order was Picked Up (5); by replay time it is Out for Delivery (6).
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { from_stage: 5 });

  assert.equal(res.status, 409);
  assert.match(res.body.error, /already moved on/);
  assert.equal(res.body.currentStatus, 'Out for Delivery');
  assert.equal(db.callsTo('orders', 'update').length, 0, 'the order must not be touched');
});

test('a non-integer from_stage is rejected as a bad request', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { from_stage: 'four' });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// THE ONE THAT MATTERS. A hub pickup (stage 5) replayed after the order reached
// Out for Delivery (6) no longer matches the branch it was written for — it lands on
// the Out-for-Delivery branch, which advances to Delivered, and advanceStage marks a
// COD order PAID on delivery. That is cash recorded as collected that nobody
// collected. from_stage is what stops it.
test('a hub pickup replayed one stage late cannot deliver a COD order', async () => {
  const movedOn = {
    id: 'o1', code: 'ORD1', stage: 8, status: 'Out for Delivery', route: 'hub',
    cancelled: false, pay_method: 'Cash on Delivery',
  };
  const db = fakeSupabase({
    'orders:select': { data: [movedOn] },
    'orders:update': { data: { id: 'o1', status: 'Delivered' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: HUB });
  const res = await app.post('/o1/scan', { from_stage: 7, agent_id: 'a1' });

  assert.equal(res.status, 409);
  assert.equal(db.callsTo('orders', 'update').length, 0, 'no delivery, and no cash marked paid');
});

// ── Compare-and-swap: the guard that makes a CONCURRENT scan safe ───────────────
// from_stage closes the gap between the user looking and the request arriving. This
// closes the gap between the route's own read and its write.

test('the stage update is pinned to the stage that was read', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  await app.post('/o1/scan', {});

  const { filters } = db.callsTo('orders', 'update')[0];
  assert.ok(
    filters.some(([op, col, val]) => op === 'eq' && col === 'stage' && val === 6),
    'the update must compare-and-swap on stage, or two scanners each advance it',
  );
});

test('losing the compare-and-swap answers 409, not a false success', async () => {
  // The update matches no row: someone else advanced the order in between.
  const db = fakeSupabase({
    'orders:select': { data: [outForDelivery()] },
    'orders:update': { data: [] },
  });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', {});

  assert.equal(res.status, 409);
  assert.match(res.body.error, /updated by someone else/);
});

// ── POST /:id/pack — the seller marks their accepted order Packed ───────────────
// Packing follows acceptance: Order Accepted (stage 2) → Packed (stage 3). The route
// re-checks farmer role, that the order is Order Accepted, and that the seller
// actually has items on the order — the UI button is only a mirror of these guards.
const FARMER = { id: 'f1', role: 'farmer', fname: 'Murugan' };

function placed(extra = {}) {
  return {
    id: 'o1',
    code: 'ORD1',
    stage: 2,
    status: 'Order Accepted',
    route: 'direct',
    cancelled: false,
    pay_method: 'UPI',
    ...extra,
  };
}

function packDb(order, items = [{ id: 'i1' }]) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'order_items:select': { data: items },
    'orders:update': { data: { id: 'o1', status: 'Packed', stage: 3 } },
    'users:select': { data: { id: 'f1', orders_fulfilled: 0 } },
    'users:update': { data: { id: 'f1' } },
  });
}

test('a farmer with items packs an accepted order → Packed', async () => {
  const db = packDb(placed());
  app = await mountRoute('delivery', { supabase: db, user: FARMER });
  const res = await app.post('/o1/pack', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Packed');
  assert.equal(update.stage, 3);
});

test('a non-farmer cannot pack, and nothing is written', async () => {
  const db = packDb(placed());
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/pack', {});

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('packing is refused unless the order has been accepted', async () => {
  const db = packDb(placed({ stage: 4, status: 'VCO Verified' }));
  app = await mountRoute('delivery', { supabase: db, user: FARMER });
  const res = await app.post('/o1/pack', {});

  assert.equal(res.status, 409);
  assert.match(res.body.error, /Cannot pack/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a farmer with no items on the order cannot pack it', async () => {
  const db = packDb(placed(), []); // this seller has no line on the order
  app = await mountRoute('delivery', { supabase: db, user: FARMER });
  const res = await app.post('/o1/pack', {});

  assert.equal(res.status, 403);
  assert.match(res.body.error, /no items/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── POST /:id/accept — seller accepts within the window (Order Received → Accepted)
function acceptDb(order, items = [{ id: 'i1' }]) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'order_items:select': { data: items },
    'orders:update': { data: { id: 'o1', status: 'Order Accepted', stage: 2 } },
  });
}

function received(extra = {}) {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  return {
    id: 'o1', code: 'ORD1', stage: 1, status: 'Order Received', route: 'direct',
    cancelled: false, pay_method: 'UPI', accept_deadline: future, ...extra,
  };
}

test('a seller accepts a received order within the window → Order Accepted', async () => {
  const db = acceptDb(received());
  app = await mountRoute('delivery', { supabase: db, user: FARMER });
  const res = await app.post('/o1/accept', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Order Accepted');
  assert.equal(update.stage, 2);
  assert.ok(update.accepted_at, 'accepted_at is stamped');
});

test('accepting after the deadline is refused with 409', async () => {
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const db = acceptDb(received({ accept_deadline: past }));
  app = await mountRoute('delivery', { supabase: db, user: FARMER });
  const res = await app.post('/o1/accept', {});

  assert.equal(res.status, 409);
  assert.match(res.body.error, /window/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('accepting notifies the village VCO and the seller\'s Hub Incharge', async () => {
  const updated = {
    id: 'o1', code: 'ORD1', status: 'Order Accepted', stage: 2,
    village: 'Alangudi', district: 'Pudukkottai', pickup_hub_id: 'hub-1', seller_name: 'Ravi',
  };
  const db = fakeSupabase({
    'orders:select': { data: [received({ village: 'Alangudi', district: 'Pudukkottai', pickup_hub_id: 'hub-1' })] },
    'order_items:select': { data: [{ id: 'i1' }] },
    'orders:update': { data: updated },
    'order_history:insert': { data: [] },
    'users:select': { data: [
      { id: 'vco1', role: 'admin', admin_role: 'VCO', status: 'active', service_villages: ['Alangudi'] },
      { id: 'hub-inch1', role: 'admin', admin_role: 'Hub Incharge', status: 'active', hub_id: 'hub-1' },
    ] },
    'notifications:insert': { data: [] },
  });
  app = await mountRoute('delivery', { supabase: db, user: FARMER });

  const res = await app.post('/o1/accept', {});

  assert.equal(res.status, 200);
  const notified = db
    .callsTo('notifications', 'insert')
    .flatMap((c) => (Array.isArray(c.payload) ? c.payload : [c.payload]))
    .map((r) => r.user_id);
  assert.ok(notified.includes('vco1'), 'the village VCO must be notified');
  assert.ok(notified.includes('hub-inch1'), 'the Hub Incharge must be notified');
});

// ── POST /:id/status — senior-admin manual override to ANY status ───────────────
// Unlike a scan or /advance (one step forward), this SETS the order to any status
// on its route — forward, backward, or a jump. Restricted to senior admins,
// validated against the order's route, and it keeps the delivery/pickup stamps
// consistent with the target.
const HO = { id: 'h9', role: 'admin', admin_role: 'Head Office', fname: 'Lakshmi' };

function statusDb(order, updated = { id: 'o1' }) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'orders:update': { data: updated },
  });
}

test('a senior admin can jump an order forward to any status on its route', async () => {
  const db = statusDb(placed({ stage: 3, status: 'Packed' }));
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'Picked Up', reason: 'Scanner was down' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Picked Up');
  assert.equal(update.stage, 5); // a jump of two stages, which /advance could not do
});

test('moving to Delivered stamps delivered_at and never books COD cash', async () => {
  const order = placed({ stage: 6, status: 'Out for Delivery', pay_method: 'Cash on Delivery' });
  const db = statusDb(order);
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'Delivered', reason: 'Agent phone died at the door' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Delivered');
  assert.ok(update.delivered_at, 'delivered_at is stamped');
  assert.equal(update.pay_status, undefined, 'an override records what someone said, not that cash arrived');
});

test('reversing out of Delivered clears the delivery stamp', async () => {
  const db = statusDb(placed({ stage: 7, status: 'Delivered' }));
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'Packed', reason: 'Wrong scan' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Packed');
  assert.ok('delivered_at' in update && update.delivered_at === null, 'delivered_at is cleared');
  assert.equal(update.delivered_lat, null);
});

test('a hub-only status is rejected for a direct-route order, and nothing is written', async () => {
  const db = statusDb(placed({ stage: 3, status: 'Packed' }));
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'At Hub', reason: 'Wrong scan' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /not a valid status/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('setting the status the order is already at is a 400', async () => {
  const db = statusDb(placed({ stage: 3, status: 'Packed' }));
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'Packed', reason: 'Wrong scan' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /already/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a cancelled order cannot be moved by the override, and nothing is written', async () => {
  const db = statusDb(placed({ stage: 3, status: 'Packed', cancelled: true }));
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', { status: 'Delivered', reason: 'Wrong scan' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /cancelled/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a non-senior admin (Delivery Agent) cannot set status, and nothing is written', async () => {
  const db = statusDb(placed({ stage: 3, status: 'Packed' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/status', { status: 'Delivered' });

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a missing target status is a 400 before any query runs', async () => {
  const db = statusDb(placed());
  app = await mountRoute('delivery', { supabase: db, user: HO });
  const res = await app.post('/o1/status', {});

  assert.equal(res.status, 400);
  assert.match(res.body.error, /required/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── POST /:id/confirm-received — the customer confirms receipt → Delivered ──────
// The ONE status action a consumer owns: an Out-for-Delivery order they own can be
// confirmed received, which completes it and unlocks rating. Server re-checks role,
// ownership, and that the order is actually Out for Delivery.

test('a customer confirms receipt of their Out-for-Delivery order → Delivered', async () => {
  const db = dbFor(outForDelivery({ consumer_id: 'c1' })); // CONSUMER.id === 'c1'
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/confirm-received', {});

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.status, 'Delivered');
  assert.ok(update.delivered_at, 'delivered_at is stamped');
});

test('a delivery agent cannot confirm receipt, and nothing is written', async () => {
  const db = dbFor(outForDelivery({ consumer_id: 'c1' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/confirm-received', {});

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('a customer cannot confirm someone else’s order', async () => {
  const db = dbFor(outForDelivery({ consumer_id: 'someone-else' }));
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/confirm-received', {});

  assert.equal(res.status, 403);
  assert.match(res.body.error, /your own/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('confirmation is refused before the order is Out for Delivery', async () => {
  const db = dbFor(outForDelivery({ consumer_id: 'c1', stage: 5, status: 'Picked Up' }));
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/confirm-received', {});

  assert.equal(res.status, 400);
  assert.match(res.body.error, /Cannot confirm receipt yet/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── PATCH /route — the stage must be re-derived, not left dangling ──────────────
// `stage` is an index into the ROUTE'S OWN map, and the two maps disagree about what
// an index means ('Picked Up' is 3 on direct, 5 on hub). Writing `route` alone would
// leave the stage pointing at a different status than the order is actually in —
// silently relabelling it without anything having moved.

// Rerouting hub↔direct is the Delivery Assignment authority — Hub Incharge (+ Admin)
// under the RBAC matrix; the tiered managers are view-only here.
const SENIOR = { id: 's1', role: 'admin', admin_role: 'Hub Incharge', fname: 'Hub' };

test('switching a Picked Up order to the hub route re-derives its stage', async () => {
  const pickedUpDirect = {
    id: 'o1', code: 'ORD1', stage: 5, status: 'Picked Up', route: 'direct',
    cancelled: false, pay_method: 'UPI',
  };
  const db = fakeSupabase({
    'orders:select': { data: [pickedUpDirect] },
    'orders:update': { data: { id: 'o1', route: 'hub' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: SENIOR });
  const res = await app.patch('/o1/route', { route: 'hub' });

  assert.equal(res.status, 200);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.route, 'hub');
  // 'Picked Up' is index 7 on the hub map — NOT the 5 it was on direct.
  assert.equal(update.stage, 7, 'the stage must follow the status into the new map');
});

test('an At Hub order cannot be switched to the direct route', async () => {
  const db = fakeSupabase({ 'orders:select': { data: [atHub()] } });
  app = await mountRoute('delivery', { supabase: db, user: SENIOR });
  const res = await app.patch('/o1/route', { route: 'direct' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /cannot be switched/);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── eligible-agents: VCO as a nearby delivery agent ───────────────────────────
// The delivery leg offers Delivery Agents (district-wide fallback) PLUS VCOs
// flagged can_deliver, but only where that VCO's service_areas actually cover the
// delivery village (nearby only). A plain VCO (no flag) is never offered, and a
// non-management/other role never enters the pool.
const REQ = { id: 'req1', role: 'admin', admin_role: 'VCO', fname: 'Requester' };

function eligibleDb() {
  const order = {
    id: 'o1',
    district: 'Pudukkottai',
    delivery_village: 'Alangudi',
    village: 'Alangudi',
    delivery_address: {},
  };
  const users = [
    { id: 'da1', fname: 'DA', admin_role: 'Delivery Agent', can_deliver: false,
      district: 'Pudukkottai', status: 'active', service_villages: ['Alangudi'], service_areas: [] },
    { id: 'vco_cov', fname: 'VcoCover', admin_role: 'VCO', can_deliver: true,
      district: 'Pudukkottai', status: 'active', service_villages: ['Alangudi'], service_areas: [] },
    { id: 'vco_far', fname: 'VcoFar', admin_role: 'VCO', can_deliver: true,
      district: 'Pudukkottai', status: 'active', service_villages: ['Somewhere'], service_areas: [] },
    { id: 'vco_plain', fname: 'VcoPlain', admin_role: 'VCO', can_deliver: false,
      district: 'Pudukkottai', status: 'active', service_villages: ['Alangudi'], service_areas: [] },
    { id: 'hub1', fname: 'Hub', admin_role: 'Hub Incharge', can_deliver: false,
      district: 'Pudukkottai', status: 'active', service_villages: ['Alangudi'], service_areas: [] },
  ];
  return fakeSupabase({ 'orders:select': { data: [order] }, 'users:select': { data: users } });
}

test('eligible-agents (delivery): a covering can_deliver VCO is offered, a far one is not', async () => {
  const db = eligibleDb();
  app = await mountRoute('delivery', { supabase: db, user: REQ });
  const res = await app.get('/o1/eligible-agents?leg=delivery');

  assert.equal(res.status, 200);
  const ids = res.body.all.map((a) => a.id).sort();
  // DA (fallback) + the covering can_deliver VCO — and nobody else.
  assert.deepEqual(ids, ['da1', 'vco_cov']);
  const matchedIds = res.body.matched.map((a) => a.id).sort();
  assert.deepEqual(matchedIds, ['da1', 'vco_cov']);
});

test('eligible-agents: a plain VCO (no can_deliver) is never offered for delivery', async () => {
  const db = eligibleDb();
  app = await mountRoute('delivery', { supabase: db, user: REQ });
  const res = await app.get('/o1/eligible-agents?leg=delivery');

  const ids = res.body.all.map((a) => a.id);
  assert.ok(!ids.includes('vco_plain'), 'a VCO without the flag must not appear');
  assert.ok(!ids.includes('hub1'), 'a non delivery/VCO role must not appear');
});

test('eligible-agents (collection): VCOs are never offered — Delivery Agents only', async () => {
  const db = eligibleDb();
  app = await mountRoute('delivery', { supabase: db, user: REQ });
  const res = await app.get('/o1/eligible-agents?leg=collection');

  const ids = res.body.all.map((a) => a.id);
  assert.ok(ids.includes('da1'), 'the Delivery Agent is offered for collection');
  assert.ok(!ids.some((i) => i.startsWith('vco')), 'no VCO on the collection leg');
});

// ── eligible-agents: same-hub agents rank first (Phase 2 hub routing) ──────────
// For a DIRECT pickup the agent should come from the SELLER's own hub. An agent
// whose home hub is the order's pickup hub is flagged same_hub and sorted ahead of
// everyone else — ahead even of a better coverer from another hub.
test('eligible-agents (collection): a same-hub agent is flagged and ranked first', async () => {
  const order = {
    id: 'o1',
    district: 'Pudukkottai',
    village: 'Alangudi',
    delivery_address: {},
    pickup_hub_id: 'hubA',
  };
  const users = [
    // Covers the village but belongs to a DIFFERENT hub.
    { id: 'da_other', fname: 'Other', admin_role: 'Delivery Agent', can_deliver: false,
      district: 'Pudukkottai', status: 'active', service_villages: ['Alangudi'], service_areas: [],
      hub_id: 'hubB' },
    // Same hub as the pickup, covers nothing — must still lead.
    { id: 'da_same', fname: 'Same', admin_role: 'Delivery Agent', can_deliver: false,
      district: 'Pudukkottai', status: 'active', service_villages: [], service_areas: [],
      hub_id: 'hubA' },
  ];
  const db = fakeSupabase({ 'orders:select': { data: [order] }, 'users:select': { data: users } });
  app = await mountRoute('delivery', { supabase: db, user: REQ });
  const res = await app.get('/o1/eligible-agents?leg=collection');

  assert.equal(res.status, 200);
  assert.equal(res.body.all[0].id, 'da_same', 'same-hub agent sorts first');
  assert.equal(res.body.all.find((a) => a.id === 'da_same').same_hub, true);
  assert.equal(res.body.all.find((a) => a.id === 'da_other').same_hub, false);
});

// ── delivery-hubs: destination-hub candidates + deterministic suggestion ───────
test('delivery-hubs: suggests the consumer’s own-taluk hub, lists all district hubs', async () => {
  const order = {
    id: 'o1',
    district: 'Pudukkottai',
    delivery_address: { district: 'Pudukkottai', taluk: 'Alangudi' },
    delivery_hub_id: null,
    delivered_lat: null,
    delivered_lng: null,
  };
  const hubs = [
    { id: 'h_thiru', name: 'Thirumayam Hub', taluk: 'Thirumayam', is_active: true },
    { id: 'h_alangudi', name: 'Alangudi Hub', taluk: 'Alangudi', is_active: true },
  ];
  const db = fakeSupabase({ 'orders:select': { data: [order] }, 'hubs:select': { data: hubs } });
  app = await mountRoute('delivery', { supabase: db, user: REQ });
  const res = await app.get('/o1/delivery-hubs');

  assert.equal(res.status, 200);
  assert.equal(res.body.suggested_hub_id, 'h_alangudi', 'the consumer’s own taluk hub is suggested');
  assert.equal(res.body.hubs.length, 2);
  assert.equal(res.body.hubs[0].id, 'h_alangudi', 'the suggestion sorts first');
});

// ── POST /orders/:id/delivery-failed ─────────────────────────────────────────
// A delivery that could not be completed at the door: records an attempt WITHOUT
// advancing the order, so the parcel stays Out for Delivery for a retry.

function failDbFor(order, updateData) {
  return fakeSupabase({
    'orders:select': { data: [order] },
    'orders:update': { data: updateData === undefined ? { id: 'o1' } : updateData },
  });
}

test('delivery-failed records an attempt and does not advance the order', async () => {
  const db = failDbFor(outForDelivery({ delivery_attempts: 0, consumer_id: 'c1' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent', note: 'gate locked' });

  assert.equal(res.status, 200);
  assert.equal(res.body.attempts, 1);
  const update = db.callsTo('orders', 'update')[0].payload;
  assert.equal(update.delivery_attempts, 1);
  assert.equal(update.last_failure_reason, 'customer_absent');
  assert.ok(update.last_failure_at, 'stamps the failure time');
  assert.ok(!('status' in update), 'the order status is not advanced');
  assert.ok(!('stage' in update), 'the stage is not advanced');
  const labels = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(labels.includes('Delivery attempt failed'));
});

test('delivery-failed increments the existing attempt count', async () => {
  const db = failDbFor(outForDelivery({ delivery_attempts: 2 }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_unreachable' });

  assert.equal(res.status, 200);
  assert.equal(res.body.attempts, 3);
  assert.equal(db.callsTo('orders', 'update')[0].payload.delivery_attempts, 3);
});

test('delivery-failed rejects an unknown reason (400), writing nothing', async () => {
  const db = failDbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'bogus' });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('delivery-failed refuses an order that is not Out for Delivery (400)', async () => {
  const db = failDbFor(outForDelivery({ stage: 5, status: 'Picked Up' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent' });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('delivery-failed refuses a stale from_stage (409), writing nothing', async () => {
  const db = failDbFor(outForDelivery({ stage: 4 }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent', from_stage: 3 });

  assert.equal(res.status, 409);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('delivery-failed reports a conflict when the CAS matches no row (409)', async () => {
  const db = failDbFor(outForDelivery(), null); // update returns no row → someone delivered it
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent' });

  assert.equal(res.status, 409);
});

test('delivery-failed is forbidden to consumers (403)', async () => {
  const db = failDbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent' });

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('delivery-failed refuses an agent acting on another agent’s order (403)', async () => {
  const db = failDbFor(outForDelivery({ agent_id: 'a2' }));
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/delivery-failed', { reason: 'customer_absent' });

  assert.equal(res.status, 403);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── VCO verify: per-line quantity + quality capture (migration 059) ───────────
// Additive to verify — the order still advances to VCO Verified; the item lines are
// updated with what was received and its grade, and a short/poor line is flagged.

function verifyItemsDb(lines) {
  return fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
    'order_items:select': { data: lines },
    'order_items:update': { data: { id: 'i1' } },
  });
}

test('VCO verify records received qty + quality per line', async () => {
  const db = verifyItemsDb([
    { id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' },
    { id: 'i2', name: 'Onion', qty: 3, farmer_id: 'f2' },
  ]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    items: [
      { id: 'i1', verified_qty: 4, quality: 'poor' },
      { id: 'i2', verified_qty: 3, quality: 'good' },
    ],
  });

  assert.equal(res.status, 200);
  const updates = db.callsTo('order_items', 'update').map((c) => c.payload);
  assert.equal(updates.length, 2);
  assert.equal(updates[0].verified_qty, 4);
  assert.equal(updates[0].quality, 'poor');
  assert.equal(updates[1].verified_qty, 3);
  // A short (4<5) and a poor line → one 'Verification issue' history row.
  const labels = db.callsTo('order_history', 'insert').map((c) => c.payload.label);
  assert.ok(labels.includes('Verification issue'), 'flags the short/poor line');
});

test('VCO verify ignores an item id that is not a line of this order', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    items: [
      { id: 'i1', verified_qty: 5 },
      { id: 'ghost', verified_qty: 9, quality: 'good' },
    ],
  });

  assert.equal(res.status, 200);
  const updates = db.callsTo('order_items', 'update');
  assert.equal(updates.length, 1, 'only the real line is written, never the unknown one');
});

test('VCO verify skips a line with an invalid quality grade', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    items: [{ id: 'i1', verified_qty: 5, quality: 'excellent' }],
  });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('order_items', 'update').length, 0, 'a bad grade writes nothing');
});

// The VCO must weigh every line. The scan-box path (typing the order code) sends no
// items at all, so the gate lives on the server, not only in the Verify screen.
test('VCO verify refuses when no items are sent — nothing advances', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct' });

  assert.equal(res.status, 400);
  assert.match(res.body.error, /verified quantity for every item.*Tomato/);
  assert.deepEqual(res.body.missing, ['i1']);
  assert.equal(db.callsTo('orders', 'update').length, 0, 'the order stays Packed');
});

test('VCO verify refuses when one line is left unweighed (blank counts as missing)', async () => {
  const db = verifyItemsDb([
    { id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' },
    { id: 'i2', name: 'Onion', qty: 3, farmer_id: 'f1' },
  ]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    items: [
      { id: 'i1', verified_qty: 5 },
      { id: 'i2', verified_qty: '' },
    ],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(res.body.missing, ['i2']);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

test('VCO verify accepts a weighed 0 and more than ordered', async () => {
  const db = verifyItemsDb([
    { id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' },
    { id: 'i2', name: 'Onion', qty: 3, farmer_id: 'f1' },
  ]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    items: [
      { id: 'i1', verified_qty: 0 },
      { id: 'i2', verified_qty: 3.2 },
    ],
  });

  assert.equal(res.status, 200);
  const updates = db.callsTo('order_items', 'update').map((c) => c.payload.verified_qty);
  assert.deepEqual(updates, [0, 3.2]);
  // 0 < 5 is short → flagged; 3.2 > 3 is scale variance, not an issue.
  const issue = db.callsTo('order_history', 'insert').find((c) => c.payload.label === 'Verification issue');
  assert.ok(issue);
  assert.match(issue.payload.note, /Tomato: 0 vs 5/);
  assert.doesNotMatch(issue.payload.note, /Onion/);
});

test('VCO verify fails closed (500) when the order lines cannot be read', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'order_items:select': { error: { message: 'boom' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', items: WEIGHED });

  assert.equal(res.status, 500);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── Packing quality — one advisory rating per order (migration 066) ───────────
test('VCO packing rating is stored on the order and noted in the timeline — nobody is notified', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', items: WEIGHED, packing_quality: 'poor' });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('orders', 'update')[0].payload.packing_quality, 'poor');
  const note = db.callsTo('order_history', 'insert').find((c) => c.payload.label === 'Packing check');
  assert.match(note.payload.note, /rated the packing poor \(suggestion only\)/);
  assert.equal(db.callsTo('notifications', 'insert').length, 0, 'advisory — no seller alert');
});

test('VCO verify without a packing rating stores none', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', items: WEIGHED });

  assert.equal(res.status, 200);
  assert.ok(!('packing_quality' in db.callsTo('orders', 'update')[0].payload));
  assert.ok(!db.callsTo('order_history', 'insert').some((c) => c.payload.label === 'Packing check'));
});

test('VCO verify refuses an unknown packing rating', async () => {
  const db = verifyItemsDb([{ id: 'i1', name: 'Tomato', qty: 5, farmer_id: 'f1' }]);
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', items: WEIGHED, packing_quality: 'rejected' });

  assert.equal(res.status, 400);
  assert.equal(db.callsTo('orders', 'update').length, 0);
});

// ── Field proof photos (migration 060) ────────────────────────────────────────
const DATA_URI = 'data:image/jpeg;base64,' + 'A'.repeat(200);

test('deliver stores an attached proof photo as an order_proofs row', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { lat: 10.5, lng: 78.8, proof_photo: DATA_URI });

  assert.equal(res.status, 200);
  const proofs = db.callsTo('order_proofs', 'insert');
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].payload.kind, 'delivery');
  assert.equal(proofs[0].payload.image, DATA_URI);
  assert.equal(proofs[0].payload.lat, 10.5);
});

test('deliver still succeeds and stores nothing when the proof is not an image', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.post('/o1/scan', { proof_photo: 'not-a-data-uri' });

  assert.equal(res.status, 200, 'a bad photo must never block the delivery');
  assert.equal(db.callsTo('order_proofs', 'insert').length, 0);
});

test('deliver rejects an oversized proof photo but still delivers', async () => {
  const db = dbFor(outForDelivery());
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(300_001);
  const res = await app.post('/o1/scan', { proof_photo: huge });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('order_proofs', 'insert').length, 0, 'too large — not stored');
});

test('VCO verify stores an attached collection photo (kind: verify)', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', { route: 'direct', proof_photo: DATA_URI });

  assert.equal(res.status, 200);
  const proofs = db.callsTo('order_proofs', 'insert');
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].payload.kind, 'verify');
});

test('VCO verify stores up to 3 collection photos and drops the rest', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const photos = ['1', '2', '3', '4'].map((n) => DATA_URI + n);
  const res = await app.post('/o1/scan', { route: 'direct', proof_photos: photos });

  assert.equal(res.status, 200);
  const stored = db.callsTo('order_proofs', 'insert').map((c) => c.payload.image);
  assert.deepEqual(stored, photos.slice(0, 3));
});

test('a bad photo among several is skipped; the good ones are kept', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [packaged()] },
    'orders:update': { data: { id: 'o1', status: 'VCO Verified' } },
  });
  app = await mountRoute('delivery', { supabase: db, user: VCO });
  const res = await app.post('/o1/scan', {
    route: 'direct',
    proof_photos: [DATA_URI, 'not-a-data-uri', DATA_URI + 'x'],
  });

  assert.equal(res.status, 200);
  assert.equal(db.callsTo('order_proofs', 'insert').length, 2);
});

test('GET proofs returns the order’s proofs for staff', async () => {
  const db = fakeSupabase({
    'orders:select': { data: [outForDelivery()] },
    'order_proofs:select': { data: [{ id: 'p1', kind: 'delivery', image: DATA_URI, created_at: 't' }] },
  });
  app = await mountRoute('delivery', { supabase: db, user: AGENT });
  const res = await app.get('/o1/proofs');

  assert.equal(res.status, 200);
  assert.equal(res.body.proofs.length, 1);
  assert.equal(res.body.proofs[0].kind, 'delivery');
});

test('GET proofs is forbidden to a consumer who does not own the order', async () => {
  const db = fakeSupabase({ 'orders:select': { data: [outForDelivery({ consumer_id: 'c2' })] } });
  app = await mountRoute('delivery', { supabase: db, user: CONSUMER });
  const res = await app.get('/o1/proofs');

  assert.equal(res.status, 403);
});
