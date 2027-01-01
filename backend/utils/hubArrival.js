// The check a Hub Incharge does when a parcel arrives (HUB-04, migration 075).

const { hubInchargeIds } = require('./scope');
const { notifyMany } = require('./notifications');

const CONDITIONS = { good: 'good', damaged: 'damaged', spoiled: 'spoiled' };
const NOTE_MAX = 300;

// For the hub and the business, not for the buyer or the seller.
const HUB_CHECK_COLUMNS = [
  'hub_received_at', 'hub_items_received', 'hub_items_expected', 'hub_condition', 'hub_note', 'hub_lat', 'hub_lng',
];

/** Lines that should be in the parcel. One the VCO weighed at zero never travelled. */
const expectedItems = (lines) =>
  (lines || []).filter((l) => l.verified_qty == null || Number(l.verified_qty) > 0).length;

/**
 * Read `hub_check: { items, condition, note? }` off a check-in.
 * Returns { error, reason } to refuse, or { fields, problem } to save.
 */
function readHubCheck(body, expected, { coords, hasPhoto } = {}) {
  const c = body && body.hub_check;
  if (!c || typeof c !== 'object') {
    return {
      error: 'Record the item count and condition to receive this parcel. Open it in the Hub queue, and update the app if you do not see the check.',
      reason: 'hub_check_required',
    };
  }
  if (!Number.isInteger(c.items) || c.items < 0 || c.items > 999) {
    return { error: 'Enter how many items arrived.', reason: 'hub_check_items' };
  }
  if (c.items === 0) {
    return { error: 'If nothing arrived, do not receive the parcel. Call whoever was bringing it.', reason: 'hub_check_empty' };
  }
  if (!Object.hasOwn(CONDITIONS, c.condition)) {
    return { error: 'Choose the condition of the parcel.', reason: 'hub_check_condition' };
  }
  const problem = c.condition !== 'good' || c.items !== expected;
  if (problem && !hasPhoto) {
    return { error: 'Take a photo, because the parcel is not as expected.', reason: 'photo_required' };
  }
  const note = typeof c.note === 'string' ? c.note.trim().slice(0, NOTE_MAX) : '';
  return {
    problem,
    fields: {
      hub_received_at: new Date().toISOString(),
      hub_items_received: c.items,
      hub_items_expected: expected,
      hub_condition: c.condition,
      hub_note: note || null,
      ...(coords ? { hub_lat: coords.lat, hub_lng: coords.lng } : {}),
    },
  };
}

/** Tell whoever sent it (the VCO, or the hub before) and the staff of `hubId`, where it
 *  arrived, that it came in wrong. Best-effort. */
async function alertArrivalProblem(db, order, fields, actor, hubId) {
  const sender = order.stop_hub_id ? await hubInchargeIds(db, order.stop_hub_id) : [order.collection_assigned_by];
  const ids = new Set([...sender, ...(await hubInchargeIds(db, hubId))]);
  if (hubId) {
    const { data, error } = await db
      .from('hubs').select('hub_manager_id').eq('id', hubId).maybeSingle();
    if (error) console.error(`Order ${order.id}: hub manager lookup failed:`, error.message);
    else if (data) ids.add(data.hub_manager_id);
  }
  ids.delete(actor.id);
  const to = [...ids].filter(Boolean);
  if (!to.length) return;
  const what = [
    fields.hub_items_received !== fields.hub_items_expected
      ? `${fields.hub_items_received} of ${fields.hub_items_expected} items`
      : null,
    fields.hub_condition !== 'good' ? fields.hub_condition : null,
  ].filter(Boolean).join(', ');
  await notifyMany(to, {
    type: 'hub_arrival_problem',
    title: 'Parcel arrived with a problem',
    body: `Order ${order.code} reached the hub: ${what}.${fields.hub_note ? ` ${fields.hub_note}` : ''}`,
    data: { order_id: order.id, code: order.code },
  });
}

module.exports = { HUB_CHECK_COLUMNS, expectedItems, readHubCheck, alertArrivalProblem };
