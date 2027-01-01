const express = require('express');
const supabase = require('../db/supabase');
const { requireAuth } = require('../middleware/auth');
const { can } = require('../middleware/permissions');
const { distanceMeters, toCoord } = require('../utils/geo');
const { SPLIT_ROUTE } = require('../utils/orderSplit');
const { rollupToParent } = require('../utils/orderRollup');
const { geocodeAddress, geocodingEnabled } = require('../utils/geocode');
const { suggestDeliveryHubs } = require('../utils/hubSuggest');
const { agentServesOrder, agentDistrictFor, isHubLastMile, coverageBlockMessage } = require('../utils/agentCoverage');
const { notify, notifyMany } = require('../utils/notifications');
const { bumpFulfilled } = require('../utils/reliability');
const { notifyCollectionParties } = require('../utils/collectionNotify');
const { lineSums, moneyAfterDecline } = require('../utils/partialDecline');
const { restockLines } = require('../utils/cancelOrder');
const {
  LEG_COLS,
  AFTER_PICKUP,
  RELEASE_REASONS,
  pickupClockFields,
  releasableLegFor,
  legForOrder,
  assignFields,
  clearFields,
  acceptFields,
  pendingLegFor,
  assignedCopy,
  fullName,
} = require('../utils/agentAssignment');
const {
  REJECT_REASONS, NOT_READY_REASONS, has: hasReason, sellerIdsOf,
  rejectWholeParcel, takeOffRejected, settleRejectedLines,
} = require('../utils/collectionReject');
const { parseVisit, visitText, saveVisit } = require('../utils/collectionVisit');
const { ON_ROAD, recentPosition } = require('../utils/agentPosition');
const { heldAt, dropHubId, receivingHubs, actingHubs, nextHubs, pinStop } = require('../utils/hubStops');
const { onDutyIds } = require('../utils/duty');
const { expectedItems, readHubCheck, alertArrivalProblem } = require('../utils/hubArrival');
const platform = require('../config/platform');
const { orderInScope, hubMayReceive, hubInchargeIds, canOverrideStatus } = require('../utils/scope');
const {
  declineWholeParcel, moveLinesOut, restoreLines, refundDeclinedLines,
} = require('../utils/declineOrder');

const router = express.Router();
router.use(requireAuth);

// A delivery whose captured location is more than this far from the consumer's
// pinned address is flagged in the order timeline. Generous on purpose — GPS drift
// and a pin dropped at the gate of a large plot are normal; this catches the
// "delivered in the wrong village" case, not the wrong doorstep.
const GEOFENCE_RADIUS_M = 500;

// A VCO verify captured more than this far from the seller's farm pin is flagged
// the same way. Much wider than the delivery fence because a farm pin is often a
// GEOCODED village centroid (backfillDispatchOrigin), not a GPS drop — a real
// collection can sit a kilometre or more from it. This catches "verified from home
// or the office, a village away", not a VCO standing in the wrong field.
const VERIFY_PROXIMITY_RADIUS_M = 2000;

// ── Stage maps ────────────────────────────────────────────────────────────────
// Each route type has its own ordered list of statuses.
// stage (integer stored in DB) is the index into the list for that route.

const STAGE_MAP = {
  direct: [
    'Order Placed',     // 0
    'Order Received',   // 1  seller has the order (auto at placement)
    'Order Accepted',   // 2  seller confirmed they can fulfil (within the accept window)
    'Packed',           // 3
    'VCO Verified',     // 4
    'Picked Up',        // 5
    'Out for Delivery', // 6
    'Delivered',        // 7
  ],
  // The hub lane collects the parcel to the hub FIRST and only names a last-mile
  // agent once it has arrived, so 'Picked Up' sits AFTER 'At Hub' here — it is the
  // delivery agent taking custody at the hub, not the collection from the village.
  // That is why stage integers are not comparable across routes (see PATCH /route).
  hub: [
    'Order Placed',     // 0
    'Order Received',   // 1
    'Order Accepted',   // 2
    'Packed',           // 3
    'VCO Verified',     // 4
    'In Transit',       // 5
    'At Hub',           // 6
    'Picked Up',        // 7
    'Out for Delivery', // 8
    'Delivered',        // 9
  ],
  /* The container of a multi-vendor order. It is not a parcel and nothing advances
   * it — its stage is a ROLLUP of its children (the least advanced one), which may
   * be a hub-only status even when some parts are going direct. So its map is the
   * superset, the only one that can hold every status a child might report.
   *
   * It is not selectable: PATCH /route whitelists 'hub' and 'direct' before it ever
   * reaches this map. It exists so that reading a parent — GET /:id/track builds its
   * routeMap straight from STAGE_MAP[route] — finds a list instead of undefined.
   * Without it that read threw inside an async handler, and Express 4 does not catch
   * async throws: the request never answered and the customer's order sheet spun
   * for ever. */
  split: [
    'Order Placed',     // 0
    'Order Received',   // 1
    'Order Accepted',   // 2
    'Packed',           // 3
    'VCO Verified',     // 4
    'In Transit',       // 5
    'At Hub',           // 6
    'Picked Up',        // 7
    'Out for Delivery', // 8
    'Delivered',        // 9
  ],
};

/* The parent of a multi-vendor order is a container, not a parcel: its goods are in
 * several villages and travel as separate child orders. Nothing in this file may act
 * on one — there is no single thing to verify, pick up, or hand over. The parent's
 * status is derived from its children instead (utils/orderRollup). */
const isSplitParent = (order) => order.route === SPLIT_ROUTE;
const SPLIT_PARENT_MESSAGE =
  'This order is split across several sellers. Scan the individual parcel code ' +
  '(the one ending in -1, -2, …) — the whole order is not handled as one item.';

// Who may do what. A Delivery Agent and a VCO are NOT hub staff.
const SENIOR_ADMIN_ROLES = ['Head Office', 'State Head', 'Zonal Manager', 'Regional Manager', 'District Manager'];
const isSeniorAdmin = (r) => SENIOR_ADMIN_ROLES.includes(r);
const isHubStaff = (r) => r === 'Hub Incharge' || r === 'Hub Manager' || isSeniorAdmin(r);

// Answer 403 unless this user may act on this order; true when they may. A scope check
// that cannot be answered refuses rather than waving the request through.
async function refuseOutOfScope(req, res, order) {
  try {
    if (await orderInScope(supabase, req.user, order)) return false;
  } catch (e) {
    console.error(`Order ${order.id}: scope check failed:`, e.message);
    res.status(500).json({ error: 'Could not verify your access to this order. Please try again.' });
    return true;
  }
  res.status(403).json({ error: 'This order is outside your area.' });
  return true;
}

// Answer 403 when a parcel belongs to another hub; true when it did. Custody goes with the
// hub the parcel is bound for, not with everyone in its district.
async function refuseOtherHub(req, res, order) {
  try {
    if (await hubMayReceive(supabase, req.user, order)) return false;
  } catch (e) {
    console.error(`Order ${order.id}: hub check failed:`, e.message);
    res.status(500).json({ error: 'Could not verify your hub. Please try again.' });
    return true;
  }
  res.status(403).json({ error: 'This parcel is bound for a different hub.' });
  return true;
}

// Before route is decided, use direct as the reference for stages 0-3
function resolveRoute(order) {
  return order.route || 'direct';
}

function statusForStage(route, stage) {
  const map = STAGE_MAP[route] || STAGE_MAP.direct;
  return map[stage] || null;
}

// ── Shared: advance an order one stage forward ────────────────────────────────
// `deliveryCoords` ({ lat, lng } or null) is proof-of-delivery location; it is only
// written when THIS transition is the one to Delivered, alongside delivered_at.
async function advanceStage(order, actorLabel, extraUpdates = {}, deliveryCoords = null) {
  const route = resolveRoute(order);
  const newStage = order.stage + 1;
  const newStatus = statusForStage(route, newStage);

  if (!newStatus) {
    return { error: 'Order is already at the final stage.' };
  }

  const now = new Date().toISOString();
  const delivering = newStatus === 'Delivered';

  // Geofence: distance (m) from the agent's captured fix to the consumer's pinned
  // delivery address. Only on delivery, and only when BOTH points exist — a delivery
  // with no fix, or an order whose address was never pinned, is not comparable (null).
  let deliveryDistance = null;
  if (delivering && deliveryCoords) {
    const pin = order.delivery_address;
    if (pin && typeof pin === 'object') {
      deliveryDistance = distanceMeters(deliveryCoords.lat, deliveryCoords.lng, pin.lat, pin.lng);
    }
  }

  const updates = {
    stage: newStage,
    status: newStatus,
    updated_at: now,
    ...(delivering ? { delivered_at: now } : {}),
    ...(delivering && deliveryCoords
      ? { delivered_lat: deliveryCoords.lat, delivered_lng: deliveryCoords.lng }
      : {}),
    ...(deliveryDistance !== null ? { delivery_distance_m: Math.round(deliveryDistance) } : {}),
    ...(newStatus === 'Picked Up'  ? { picked_up_at: now } : {}),
    // COD orders collect cash at doorstep — mark paid on delivery
    ...(delivering && order.pay_method === 'Cash on Delivery' ? { pay_status: 'paid' } : {}),
    ...extraUpdates,
  };
  // An agent who accepted early is on the clock only now that the parcel is ready.
  Object.assign(updates, pickupClockFields({ ...order, ...updates }));

  // Compare-and-swap on the stage we read. Advancing is a read-modify-write, so
  // filtering only on id lets two writers each read stage N and each advance it —
  // two steps for one real event. Pinning the update to the stage this request
  // observed means the loser matches no row and is told, instead of double-advancing.
  // maybeSingle, not single: no match is the CONFLICT answer here, not an error.
  const { data: updated, error } = await supabase
    .from('orders')
    .update(updates)
    .eq('id', order.id)
    .eq('stage', order.stage)
    .select()
    .maybeSingle();

  if (error) return { error: 'Could not advance order stage.' };
  if (!updated) return { conflict: true };

  // The stage change above is committed. A failed timeline row must not report it
  // as a failure — but it must not vanish either.
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: newStatus,
    note: `${newStatus} — by ${actorLabel}.`,
  });
  if (histErr) console.error(`Order ${order.id}: '${newStatus}' history entry failed:`, histErr.message);

  // Geofence breach: surface an off-site delivery in the timeline so it is visible
  // without anyone querying the distance column. Advisory — the delivery still stands.
  if (deliveryDistance !== null && deliveryDistance > GEOFENCE_RADIUS_M) {
    const meters = Math.round(deliveryDistance);
    const { error: geoErr } = await supabase.from('order_history').insert({
      order_id: order.id,
      label: 'Off-site delivery',
      note: `Delivered ~${meters} m from the pinned address (geofence ${GEOFENCE_RADIUS_M} m).`,
    });
    if (geoErr) console.error(`Order ${order.id}: geofence note failed:`, geoErr.message);
  }

  /* If this was one parcel of a multi-vendor order, the customer's view of that
   * order just changed: its headline status is the least-advanced parcel, and a COD
   * order is only paid once every parcel has been handed over. A no-op for an
   * ordinary order, which has no parent.
   *
   * Deliberately not part of the compare-and-swap above and deliberately not fatal:
   * the parcel HAS moved and the agent must be told so. A parent left briefly stale
   * is repaired by the next child event; a scan rejected because a summary row
   * failed to update is a delivery stopped for no reason. */
  await rollupToParent(order.parent_order_id);

  // Notify the buyer on the transitions they actually care about — not every micro
  // step. Best-effort (see utils/notifications); a split parcel notifies per parcel.
  if (order.consumer_id && (newStatus === 'Out for Delivery' || newStatus === 'Delivered')) {
    const label = order.code || 'your order';
    notify(order.consumer_id, {
      type: newStatus === 'Delivered' ? 'order_delivered' : 'order_out_for_delivery',
      title: newStatus === 'Delivered' ? 'Order delivered' : 'Out for delivery',
      body:
        newStatus === 'Delivered'
          ? `${label} has been delivered. Enjoy!`
          : `${label} is out for delivery.`,
      data: { order_id: order.id, code: order.code || null },
    });
  }

  return { updated, newStatus };
}

// The order moved between advanceStage's read and its write — another scanner got
// there first. Refuse rather than guess: the caller was acting on a stage that no
// longer exists. 409 so a queued replay drops instead of retrying (classifyReplay).
function conflictResponse(res) {
  return res.status(409).json({
    error: 'This order was just updated by someone else. Reload and try again.',
  });
}

// ── Helper: fetch order and guard against cancelled/delivered ─────────────────
async function fetchActiveOrder(id, res) {
  const isCode = id.startsWith('ORD');
  let q = supabase.from('orders').select('*');
  q = isCode ? q.eq('code', id) : q.eq('id', id);
  const { data: order, error } = await q.single();

  if (error || !order) { res.status(404).json({ error: 'Order not found.' }); return null; }
  if (order.cancelled)  { res.status(400).json({ error: 'Order is cancelled.' }); return null; }
  if (order.status === 'Delivered') { res.status(400).json({ error: 'Order is already delivered.' }); return null; }
  if (isSplitParent(order)) { res.status(400).json({ error: SPLIT_PARENT_MESSAGE }); return null; }
  return order;
}

// Proximity-verified collection. The VCO's verify fix is compared to the seller's
// farm pin; a verify beyond VERIFY_PROXIMITY_RADIUS_M gets an advisory timeline note,
// exactly like an off-site delivery. ADVISORY ONLY and FAIL-OPEN: no fix, no pin, no
// seller, or a failed read all mean "cannot compare" and add nothing — the verify has
// already committed and is never undone or refused here. Many farmers have no pin.
async function flagOffSiteVerify(order, fix, actorLabel) {
  // A split child names its seller; a single-seller order reads it off the items
  // (same resolution as backfillDispatchOrigin).
  let farmerId = order.seller_id || null;
  if (!farmerId) {
    const { data: items, error: iErr } = await supabase
      .from('order_items').select('farmer_id').eq('order_id', order.id);
    if (iErr) {
      console.error(`Order ${order.id}: verify-proximity item lookup failed:`, iErr.message);
      return;
    }
    const withFarmer = (items || []).find((i) => i.farmer_id);
    farmerId = withFarmer ? withFarmer.farmer_id : null;
  }
  if (!farmerId) return;

  const { data: farmer, error: fErr } = await supabase
    .from('users').select('farm_lat, farm_lng').eq('id', farmerId).maybeSingle();
  if (fErr) {
    console.error(`Order ${order.id}: verify-proximity farm lookup failed:`, fErr.message);
    return;
  }
  if (!farmer) return;

  const d = distanceMeters(fix.lat, fix.lng, toCoord(farmer.farm_lat), toCoord(farmer.farm_lng));
  if (d === null || d <= VERIFY_PROXIMITY_RADIUS_M) return;

  const km = (d / 1000).toFixed(1);
  const { error: noteErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Off-site verification',
    note: `Verified by ${actorLabel} ~${km} km from the farm pin (limit ${VERIFY_PROXIMITY_RADIUS_M / 1000} km).`,
  });
  if (noteErr) console.error(`Order ${order.id}: off-site verification note failed:`, noteErr.message);
}

// Optional "where the scanner is" coordinates on a scan body. One generic lat/lng
// serves every handoff — the stage decides which column it lands in (verified_* at
// VCO, delivered_* at delivery, dispatched_* at the hub). Absent → { coords: null }
// (location was declined; the scan proceeds). Malformed → an { error } the caller
// turns into a 400, so a bad pair never lands in a row.
function parseScanCoords(body) {
  const { lat: rawLat, lng: rawLng } = body || {};
  if (rawLat == null && rawLng == null) return { coords: null };
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { error: 'Invalid location.' };
  }
  return { coords: { lat, lng } };
}

// ── VCO per-line verification (migration 059) ─────────────────────────────────
// The quality grades a VCO may assign to a received line. A grade is a record, not a
// workflow state — 'rejected' flags the line and tells the seller; it does not cancel.
const ITEM_QUALITIES = ['good', 'fair', 'poor', 'rejected'];

// The VCO's one optional rating of how the parcel was packed (migration 066).
// Advisory only — recorded and shown in the timeline, never acted on.
const PACKING_QUALITIES = ['good', 'fair', 'poor'];

// A line's weighed quantity as sent at verify, or null when it is missing or not a
// usable number. '' counts as missing (Number('') would read it as a weighed 0).
function weighedQty(raw) {
  const v = raw && raw.verified_qty;
  if (v === undefined || v === null || v === '') return null;
  const q = Number(v);
  return Number.isFinite(q) && q >= 0 ? q : null;
}

// Persist the received quantity (+ any legacy per-line quality) the VCO recorded at
// verify, and tell any seller whose line came up short or graded poor/rejected.
// `lines` are the order's real lines, loaded by the route — the source of truth for
// which ids are valid, the ordered quantity to compare against, and which seller to
// notify. Best-effort by design: the order has ALREADY advanced to VCO Verified by
// the time this runs, so a failure here must not fail the request — it logs and
// moves on. Returns a small summary.
async function applyItemVerification(order, lines, rawItems, actor) {
  const summary = { updated: 0, short: 0, flagged: 0 };
  try {
    const byId = new Map((lines || []).map((l) => [l.id, l]));
    const sellersToNotify = new Set();
    const notes = [];

    for (const raw of rawItems) {
      const line = raw && raw.id ? byId.get(raw.id) : null;
      if (!line) continue; // ignore ids that are not lines of this order

      const update = {};
      if (raw.verified_qty !== undefined && raw.verified_qty !== null && raw.verified_qty !== '') {
        const q = Number(raw.verified_qty);
        if (!Number.isFinite(q) || q < 0) continue; // a bad number skips the whole line
        update.verified_qty = q;
      }
      if (raw.quality !== undefined && raw.quality !== null && raw.quality !== '') {
        if (!ITEM_QUALITIES.includes(raw.quality)) continue;
        update.quality = raw.quality;
      }
      if (raw.note !== undefined && raw.note !== null) {
        update.verify_note = String(raw.note).trim().slice(0, 300) || null;
      }
      if (Object.keys(update).length === 0) continue;

      const { error: upErr } = await supabase
        .from('order_items')
        .update(update)
        .eq('id', line.id)
        .eq('order_id', order.id); // never touch another order's line
      if (upErr) {
        console.error(`Order ${order.id}: verify item ${line.id} update failed:`, upErr.message);
        continue;
      }
      summary.updated += 1;

      const isShort = update.verified_qty !== undefined && update.verified_qty < Number(line.qty);
      const isFlagged = update.quality === 'poor' || update.quality === 'rejected';
      if (isShort) {
        summary.short += 1;
        notes.push(`${line.name}: ${update.verified_qty} vs ${line.qty} ordered`);
      }
      if (isFlagged) {
        summary.flagged += 1;
        notes.push(`${line.name}: ${update.quality}`);
      }
      if ((isShort || isFlagged) && line.farmer_id) sellersToNotify.add(line.farmer_id);
    }

    if (notes.length) {
      const { error: histErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label: 'Verification issue',
        note: `VCO ${actor.fname} flagged — ${notes.join('; ')}.`,
      });
      if (histErr) console.error(`Order ${order.id}: verify issue history failed:`, histErr.message);
    }

    for (const sellerId of sellersToNotify) {
      notify(sellerId, {
        type: 'verify_issue',
        title: 'Quality/quantity check',
        body: `The VCO flagged an item on ${order.code || 'an order'} at collection. Please review.`,
        data: { order_id: order.id, code: order.code || null },
      });
    }
  } catch (e) {
    console.error(`Order ${order.id}: applyItemVerification threw:`, e && e.message);
  }
  return summary;
}

// ── Field proof photo (migration 060) ─────────────────────────────────────────
// The frontend downscales to a small JPEG data URI (~45-90 KB) before sending. Cap
// what we accept so a raw multi-MB camera dump never lands in a row, and require the
// data:image shape. A proof NEVER blocks the hand-off: an absent or rejected photo is
// simply not stored (logged), and the scan proceeds — so this is best-effort and is
// only ever called AFTER the status has already advanced.
const PROOF_MAX_CHARS = 300_000; // ~220 KB decoded — comfortably above a 640px JPEG

// A hand-off carries at most this many photos: `proof_photos` (an array) and/or the
// original single `proof_photo`, which older app builds still send.
const MAX_PROOFS = 3;

// A photo storeProof will actually keep. Checked up front at delivery, where a photo is
// the only stand-in for the customer's code.
const usablePhoto = (img) =>
  typeof img === 'string' && img.startsWith('data:image/') && img.length <= PROOF_MAX_CHARS;
const hasUsableProof = (body) =>
  usablePhoto(body && body.proof_photo) ||
  (Array.isArray(body && body.proof_photos) && body.proof_photos.some(usablePhoto));

async function storeProof(order, kind, body, userId) {
  const sent = [];
  if (body && body.proof_photo != null && body.proof_photo !== '') sent.push(body.proof_photo);
  if (body && Array.isArray(body.proof_photos)) sent.push(...body.proof_photos);
  if (!sent.length) return; // no photo attached — nothing to do
  if (sent.length > MAX_PROOFS) {
    console.error(`Order ${order.id}: ${sent.length} proof photos (${kind}) sent — keeping the first ${MAX_PROOFS}.`);
  }
  const coords = parseScanCoords(body);
  for (const img of sent.slice(0, MAX_PROOFS)) {
    if (typeof img !== 'string' || !img.startsWith('data:image/') || img.length > PROOF_MAX_CHARS) {
      console.error(`Order ${order.id}: proof photo (${kind}) rejected — bad shape or too large.`);
      continue;
    }
    const row = {
      order_id: order.id,
      kind,
      image: img,
      created_by: userId || null,
    };
    if (!coords.error && coords.coords) {
      row.lat = coords.coords.lat;
      row.lng = coords.coords.lng;
    }
    const { error } = await supabase.from('order_proofs').insert(row);
    if (error) console.error(`Order ${order.id}: proof photo (${kind}) insert failed:`, error.message);
  }
}

// ── POST /orders/:id/accept  (farmer only) ────────────────────────────────────
// The seller confirms they can fulfil the order (Order Received → Order Accepted).
// Must happen before the acceptance deadline — after it, the nightly sweep will have
// auto-cancelled the order, and a late accept here is refused so the two never race.
router.post('/:id/accept', async (req, res) => {
  if (req.user.role !== 'farmer') {
    return res.status(403).json({ error: 'Only the seller can accept an order.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;

  if (order.status !== 'Order Received') {
    return res.status(409).json({ error: `Cannot accept. Order is currently: "${order.status}".` });
  }
  if (order.accept_deadline && new Date(order.accept_deadline) < new Date()) {
    return res.status(409).json({ error: 'The acceptance window for this order has closed.' });
  }

  const { data: items, error: itemsErr } = await supabase
    .from('order_items')
    .select('id')
    .eq('order_id', order.id)
    .eq('farmer_id', req.user.id);
  if (itemsErr) {
    console.error('Accept item check failed:', itemsErr.message);
    return res.status(500).json({ error: 'Could not verify your items in this order. Please try again.' });
  }
  if (!items || items.length === 0) {
    return res.status(403).json({ error: 'You have no items in this order.' });
  }

  const { updated, error, conflict } = await advanceStage(
    order,
    `Farmer ${req.user.fname}`,
    { accepted_at: new Date().toISOString() },
  );
  if (conflict) return conflictResponse(res);
  if (error) return res.status(500).json({ error });

  // Tell the village VCO and the seller's Hub Incharge a collection is coming.
  await notifyCollectionParties(updated, 'accepted');

  res.json({ ok: true, message: 'Order accepted.', newStatus: updated.status, order: updated });
});

// ── POST /orders/:id/decline-items  (farmer: decline some lines, accept the rest) ──
// Body: { item_ids: [order_items.id, ...], reason?: string }.
// Only inside the acceptance window (Order Received) may the seller decline any of
// THEIR lines — once accepted, the parcel can only be packed. Declining every line of the parcel is a whole-parcel decline
// (cancel + refund + reliability). Declining some lines moves them out of
// order_items (utils/declineOrder), takes their value off the bill (charges stay —
// utils/partialDecline), restocks them, refunds a prepaid customer, and leaves the
// parcel Order Accepted with partially_accepted = true → shown "Partially Accepted".
router.post('/:id/decline-items', async (req, res) => {
  if (req.user.role !== 'farmer') {
    return res.status(403).json({ error: 'Only the seller can decline items.' });
  }
  const ids = Array.isArray(req.body && req.body.item_ids)
    ? [...new Set(req.body.item_ids.filter((x) => typeof x === 'string' && x))]
    : [];
  if (ids.length === 0) return res.status(400).json({ error: 'Choose at least one item to decline.' });
  const reason = typeof (req.body && req.body.reason) === 'string' ? req.body.reason.trim().slice(0, 200) : '';

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (order.status !== 'Order Received') {
    return res.status(409).json({ error: `Cannot decline items. Order is currently: "${order.status}".` });
  }
  if (order.accept_deadline && new Date(order.accept_deadline) < new Date()) {
    return res.status(409).json({ error: 'The acceptance window for this order has closed.' });
  }

  const { data: lines, error: linesErr } = await supabase
    .from('order_items')
    .select('*')
    .eq('order_id', order.id);
  if (linesErr) {
    console.error('Decline items: line read failed:', linesErr.message);
    return res.status(500).json({ error: 'Could not load the order items. Please try again.' });
  }
  const mine = (lines || []).filter((l) => l.farmer_id === req.user.id);
  if (mine.length === 0) return res.status(403).json({ error: 'You have no items in this order.' });
  const picked = mine.filter((l) => ids.includes(l.id));
  if (picked.length !== ids.length) {
    return res.status(400).json({ error: 'Some of those items are not yours or are no longer in this order.' });
  }

  // Every line declined → it is simply a decline of the parcel.
  if (picked.length === lines.length) {
    const { refunds } = await declineWholeParcel(order, reason);
    return res.json({
      message: 'Order declined.',
      declined: 'all',
      ...(refunds.length ? { refund: { amount_paise: refunds[0].amount_paise, to: refunds[0].to } } : {}),
    });
  }

  // Partial. Read the split parent BEFORE any write — its total drop is the refund.
  let parentBefore = null;
  if (order.parent_order_id) {
    const { data: parent, error: parentErr } = await supabase
      .from('orders')
      .select('total, pay_status, pay_method, refund_amt')
      .eq('id', order.parent_order_id)
      .maybeSingle();
    if (parentErr) {
      console.error('Decline items: parent read failed:', parentErr.message);
      return res.status(500).json({ error: 'Could not load the order. Please try again.' });
    }
    parentBefore = parent;
  }

  const sums = lineSums(picked);
  const extra = { ...moneyAfterDecline(order, sums), partially_accepted: true };

  const moved = await moveLinesOut(order, picked, reason);
  if (moved.error) {
    console.error('Decline items: move failed:', moved.error);
    return res.status(500).json({ error: 'Could not decline those items. Please try again.' });
  }

  // Declining some lines IS accepting the rest: advance exactly as Accept does.
  const r = await advanceStage(order, `Farmer ${req.user.fname}`, {
    accepted_at: new Date().toISOString(),
    ...extra,
  });
  if (r.conflict || r.error) {
    await restoreLines(order, picked);
    return r.conflict ? conflictResponse(res) : res.status(500).json({ error: r.error });
  }
  const updated = r.updated;

  // Committed. Everything below is best effort and logged, never undone.
  await restockLines(picked);

  const what = picked.map((l) => `${l.name} × ${Number(l.qty)}${l.unit ? ' ' + l.unit : ''}`).join(', ');
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Partially Accepted',
    note: `Declined by seller: ${what}${reason ? ` — ${reason}` : ''}.`,
  });
  if (histErr) console.error(`Order ${order.id}: 'Partially Accepted' history failed:`, histErr.message);

  const refund = await refundDeclinedLines(order, parentBefore, sums.line);

  await notifyCollectionParties(updated, 'accepted');

  if (order.consumer_id) {
    await notify(order.consumer_id, {
      type: 'order_partially_accepted',
      title: 'Part of your order could not be supplied',
      body: `${order.seller_name || 'The seller'} could not supply: ${picked.map((l) => l.name).join(', ')}. ` +
        'The rest of your order is on its way.' +
        (refund ? ' The amount for the missing items is being refunded.' : ' You will not be charged for them.'),
      data: { order_id: order.parent_order_id || order.id, code: order.code },
    });
  }

  res.json({
    ok: true,
    message: `Order accepted — ${picked.length} item(s) declined.`,
    newStatus: updated.status,
    partially_accepted: true,
    declined: picked.map((l) => l.id),
    ...(refund ? { refund } : {}),
  });
});

// ── POST /orders/:id/pack  (farmer only) ──────────────────────────────────────
router.post('/:id/pack', async (req, res) => {
  if (req.user.role !== 'farmer') {
    return res.status(403).json({ error: 'Only farmers can mark orders as packed.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;

  // Packing follows acceptance: the seller must have accepted the order first, so
  // an un-accepted order (still within or past its acceptance window) cannot skip
  // straight to Packed. Keyed off status, never the stage number.
  if (order.status !== 'Order Accepted') {
    return res.status(409).json({ error: `Cannot pack. Order is currently: "${order.status}". Accept it first.` });
  }

  // Confirm this farmer has items in the order
  // Unread, a failed read left `items` null and the farmer was told they have no
  // items in an order that is theirs — locked out of advancing their own order,
  // and told it was a permissions problem.
  const { data: items, error: itemsErr } = await supabase
    .from('order_items')
    .select('id')
    .eq('order_id', order.id)
    .eq('farmer_id', req.user.id);

  if (itemsErr) {
    console.error('Farmer item check failed:', itemsErr.message);
    return res.status(500).json({ error: 'Could not verify your items in this order. Please try again.' });
  }
  if (!items || items.length === 0) {
    return res.status(403).json({ error: 'You have no items in this order.' });
  }

  const { updated, error, conflict } = await advanceStage(
    order,
    `Farmer ${req.user.fname}`
  );
  if (conflict) return conflictResponse(res);
  if (error) return res.status(500).json({ error });

  // Reliability credit: the seller accepted and packed their part, so it counts as
  // fulfilled (the balance to their cancellations). Best-effort — never fail the pack.
  await bumpFulfilled(req.user.id);

  // The parcel is ready — tell the village VCO to collect and the Hub Incharge it is inbound.
  await notifyCollectionParties(updated, 'packed');

  res.json({ ok: true, message: 'Order marked as Packed.', newStatus: updated.status, order: updated });
});

// ── POST /orders/:id/confirm-received  (Consumer — confirm receipt → Delivered) ─
// The one status action a CONSUMER owns. An order that is Out for Delivery has
// reached them; confirming receipt completes it (→ Delivered) and unlocks rating —
// the parallel to the agent's delivery scan, minus the proof-of-delivery GPS (the
// customer is not the courier, so no geofence is computed). A COD order is still
// marked paid, exactly as an agent delivery would: receiving the parcel is the
// payment event.
router.post('/:id/confirm-received', async (req, res) => {
  if (req.user.role !== 'consumer') {
    return res.status(403).json({ error: 'Only the customer can confirm receipt.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;

  if (order.consumer_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only confirm your own orders.' });
  }
  // Cash has to be counted by the agent. If the customer's tap could close a COD parcel,
  // it would record money as paid that nobody collected.
  if (order.pay_method === 'Cash on Delivery') {
    return res.status(400).json({
      error: 'Cash on Delivery orders are confirmed by the delivery agent when they collect the cash.',
    });
  }
  // Only from Out for Delivery: a customer cannot confirm a parcel that has not yet
  // left for them, and advanceStage from this stage lands on Delivered on both the
  // direct (4→5) and hub (6→7) maps.
  if (order.status !== 'Out for Delivery') {
    return res.status(400).json({ error: `Cannot confirm receipt yet — the order is "${order.status}".` });
  }

  const { updated, error, conflict } = await advanceStage(order, `Customer ${req.user.fname}`);
  if (conflict) return conflictResponse(res);
  if (error) return res.status(500).json({ error });

  res.json({ ok: true, message: 'Delivery confirmed. Thank you!', newStatus: updated.status, order: updated });
});

// ── POST /orders/:id/scan  ⭐ role-scoped scan ────────────────────────────────
// Body: { order_code } (from QR scan or manual entry)
// ── Pickup point of a leg (agent proximity + the job alert) ──────────────────
// Where the named agent goes to collect: the destination hub for a last-mile pickup
// at the hub; otherwise the VCO's verify fix, else the seller's farm pin. Best-effort:
// a failed read just means no pin (no km), never a failed assignment.
async function pickupPoint(order, leg) {
  if (leg === 'agent' && order.route === 'hub' && ['In Transit', 'At Hub'].includes(order.status)) {
    if (!order.delivery_hub_id) return { pin: null, where: 'the hub', hubName: null };
    const { data: hub, error } = await supabase
      .from('hubs').select('name, lat, lng').eq('id', order.delivery_hub_id).maybeSingle();
    if (error) console.error('pickupPoint hub lookup failed:', error.message);
    const pin = hub && hub.lat != null && hub.lng != null ? { lat: toCoord(hub.lat), lng: toCoord(hub.lng) } : null;
    return { pin, where: hub?.name || 'the hub', hubName: hub?.name || null };
  }
  let pin = null;
  if (order.verified_lat != null && order.verified_lng != null) {
    pin = { lat: toCoord(order.verified_lat), lng: toCoord(order.verified_lng) };
  } else {
    const { data: line, error: le } = await supabase
      .from('order_items').select('farmer_id').eq('order_id', order.id).limit(1).maybeSingle();
    if (le) console.error('pickupPoint seller lookup failed:', le.message);
    if (line?.farmer_id) {
      const { data: seller, error: se } = await supabase
        .from('users').select('farm_lat, farm_lng').eq('id', line.farmer_id).maybeSingle();
      if (se) console.error('pickupPoint farm pin lookup failed:', se.message);
      if (seller && seller.farm_lat != null && seller.farm_lng != null) {
        pin = { lat: toCoord(seller.farm_lat), lng: toCoord(seller.farm_lng) };
      }
    }
  }
  let hubName = null;
  if (leg === 'collection' && order.delivery_hub_id) {
    const { data: hubs, error: he } = await supabase
      .from('hubs').select('id, name, is_active')
      .in('id', [order.pickup_hub_id, order.delivery_hub_id].filter(Boolean));
    if (he) console.error('pickupPoint destination hub lookup failed:', he.message);
    const closed = new Set((hubs || []).filter((h) => h.is_active === false).map((h) => h.id));
    hubName = (hubs || []).find((h) => h.id === dropHubId(order, closed))?.name || null;
  }
  return { pin, where: `the VCO in ${order.village || 'the village'}`, hubName };
}

// Tell a newly named agent about the job (push + bell). Never throws.
async function alertAssignedAgent(order, leg, agentId, assignerName) {
  try {
    const [{ pin, where, hubName }, agentRow, items] = await Promise.all([
      pickupPoint(order, leg),
      supabase.from('users').select('agent_lat, agent_lng, agent_loc_at').eq('id', agentId).maybeSingle(),
      supabase.from('order_items').select('id', { count: 'exact', head: true }).eq('order_id', order.id),
    ]);
    if (agentRow.error) console.error('alertAssignedAgent agent lookup failed:', agentRow.error.message);
    if (items.error) console.error('alertAssignedAgent item count failed:', items.error.message);
    const a = recentPosition(agentRow.data);
    const m = pin && a ? distanceMeters(pin.lat, pin.lng, a.lat, a.lng) : null;
    await notify(agentId, assignedCopy(order, leg, {
      assignerName, where, hubName, km: m == null ? null : m / 1000, itemCount: items.count || 0,
    }));
  } catch (e) {
    console.error('alertAssignedAgent failed:', e && e.message);
  }
}

// Tell the agent who held this leg that the job has gone to someone else. Without it they
// ride out to a parcel the scan will refuse them. Silent when they did it themselves.
async function alertReplacedAgent(order, leg, newAgentId, actor) {
  const prev = order[LEG_COLS[leg].id];
  if (!prev || prev === newAgentId || prev === actor.id) return;
  await notify(prev, {
    type: 'agent_job_removed',
    title: 'Job given to another agent',
    body: `Order ${order.code} is no longer yours. ${actor.admin_role} ${actor.fname} gave it to another agent. Please do not collect it.`,
    data: { order_id: order.id, code: order.code, leg },
  });
}

// The receiving hub's Incharge(s) — destination hub, else the pickup hub.
function hubInchargeIdsFor(order) {
  return hubInchargeIds(supabase, order.delivery_hub_id || order.pickup_hub_id);
}

// Load + validate an agent for `leg`. Returns { agent, onDuty, serves? } or { status, body }
// to send. Someone taking the job themselves is on duty by doing so.
async function loadAssignableAgent(agentId, order, leg, assigner) {
  const { data: agent, error } = await supabase
    .from('users')
    .select(
      'id, fname, lname, phone, agent_vehicle, role, admin_role, can_deliver, status, ' +
        'district, service_areas, service_villages',
    )
    .eq('id', agentId)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) {
    console.error('Delivery agent lookup failed:', error.message);
    return { status: 500, body: { error: 'Could not look up that agent. Please try again.' } };
  }
  if (!agent) return { status: 404, body: { error: 'Agent not found.' } };
  if (agent.status && agent.status !== 'active') {
    return { status: 400, body: { error: `${fullName(agent)}'s account is ${agent.status}.`, reason: 'inactive' } };
  }
  // A VCO carrying a parcel to the hub themselves needs no delivery flag — it is
  // their own collection run.
  if (leg === 'collection' && agent.id === assigner.id && assigner.admin_role === 'VCO') return { agent, onDuty: true };
  if (leg === 'collection' && agent.admin_role !== 'Delivery Agent') {
    return { status: 400, body: { error: `${fullName(agent)} is not a Delivery Agent.`, reason: 'role' } };
  }
  let district;
  try {
    district = await agentDistrictFor(supabase, order);
  } catch (e) {
    console.error(`Order ${order.id}: agent district lookup failed:`, e.message);
    return { status: 500, body: { error: 'Could not check the delivery area. Please try again.' } };
  }
  let onDuty = agent.id === assigner.id;
  if (!onDuty) {
    try {
      onDuty = (await onDutyIds(supabase, [agent.id])).has(agent.id);
    } catch (e) {
      console.error(`Order ${order.id}: duty lookup failed:`, e.message);
      return { status: 500, body: { error: 'Could not check who is on duty. Please try again.' } };
    }
  }
  return { agent, onDuty, serves: agentServesOrder(agent, order, district) };
}

// Where the parcel is going, for the hub suggestion: the consumer address (its own
// district and taluk win over the order's), plus the pin for the distance sort.
function deliveryPlace(order) {
  const da = order.delivery_address || {};
  const lat = order.delivered_lat ?? da.lat;
  const lng = order.delivered_lng ?? da.lng;
  return {
    state: (da.state || '').trim() || null,
    district: (da.district || '').trim() || order.district || null,
    taluk: (da.taluk || '').trim() || null,
    lat: typeof lat === 'number' ? lat : null,
    lng: typeof lng === 'number' ? lng : null,
  };
}

router.post('/:id/scan', async (req, res) => {
  const u = req.user;

  if (u.role === 'consumer' || u.role === 'farmer') {
    return res.status(403).json({ error: 'Consumers and farmers cannot perform scans.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (await refuseOutOfScope(req, res, order)) return;

  // A scan says "advance one stage from where this order is NOW" — the body never
  // states which transition was intended. That is safe while the tap and the write
  // are the same instant, and unsafe the moment they are not: a write parked offline
  // and replayed one stage later performs a DIFFERENT transition. A hub dispatch
  // (stage 5) replayed at stage 6 falls through to the `stage >= 3` branch and marks
  // the order Delivered — collecting COD cash nobody collected.
  //
  // So a caller that may be delayed sends the stage it was looking at. If the order
  // has moved, we refuse rather than act. 409 is deliberate: the offline queue drops
  // a 4xx (see packages/lib offlineQueue classifyReplay) instead of retrying it, so a
  // superseded write dies quietly here rather than corrupting the order.
  const { from_stage: fromStage } = req.body || {};
  if (fromStage !== undefined && fromStage !== null) {
    if (!Number.isInteger(fromStage)) {
      return res.status(400).json({ error: 'from_stage must be an integer.' });
    }
    if (fromStage !== order.stage) {
      return res.status(409).json({
        error: `This order has already moved on — it is now "${order.status}". Nothing was changed.`,
        currentStage: order.stage,
        currentStatus: order.status,
      });
    }
  }

  // Where the scanner is, if the device shared it. Each branch below stamps it onto
  // the column for the stage it completes (VCO verify, hub dispatch, delivery).
  const coords = parseScanCoords(req.body);
  if (coords.error) return res.status(400).json({ error: coords.error });

  const adminRole = u.admin_role;
  const isAgent = adminRole === 'Delivery Agent';
  // Branches key off the STATUS, not the stage index. The two routes no longer
  // agree on what a given stage number means ('Picked Up' is 3 on direct and 5 on
  // hub), so a stage-number branch would fire on the wrong transition.
  const status = order.status;
  let result;

  // VCO scans a Packaged order → VCO Verified.
  // At verification the VCO chooses the route (direct / hub). On a DIRECT order they
  // also name the delivery agent — auto-matched against the consumer's delivery
  // village. A hub order gets its agent later, from the Hub Incharge, because until
  // the parcel reaches the hub nobody knows who will run the last mile.
  if (status === 'Packed') {
    if (adminRole !== 'VCO' && !isSeniorAdmin(adminRole)) {
      // Delivery Agents should not do VCO verify
      return res.status(403).json({ error: 'Only VCO or senior admins can verify packaged orders.' });
    }

    const { agent_id, collection_agent_id, route } = req.body;
    const extra = {};

    // The VCO must weigh every line: each one needs a verified quantity. This is the
    // gate, not just the screen — an order can also be verified by typing its code
    // into the scan box, which would otherwise skip the weighing entirely. More than
    // ordered is allowed (scale variance); less is recorded and the seller is told.
    // A line the VCO refuses carries a reject_reason instead of a weight.
    const { data: allLines, error: linesErr } = await supabase
      .from('order_items')
      .select('*')
      .eq('order_id', order.id);
    if (linesErr) {
      console.error(`Order ${order.id}: verify item lookup failed:`, linesErr.message);
      return res.status(500).json({ error: 'Could not load the items in this order. Please try again.' });
    }
    const sentItems = Array.isArray(req.body.items) ? req.body.items : [];
    const sentById = new Map(sentItems.filter((it) => it && it.id).map((it) => [it.id, it]));
    const rejectCode = (l) => (sentById.get(l.id) || {}).reject_reason;
    const rejected = (allLines || []).filter((l) => rejectCode(l));
    if (rejected.some((l) => !hasReason(REJECT_REASONS, rejectCode(l)))) {
      return res.status(400).json({
        error: 'A valid reason is required for every rejected item.',
        reasons: Object.keys(REJECT_REASONS),
      });
    }
    const lines = (allLines || []).filter((l) => !rejectCode(l));
    const unweighed = lines.filter((l) => weighedQty(sentById.get(l.id)) === null);
    if (unweighed.length) {
      return res.status(400).json({
        error: `Enter the verified quantity for every item before verifying (missing: ${unweighed
          .map((l) => l.name)
          .join(', ')}). Open the order's Verify screen to weigh them.`,
        missing: unweighed.map((l) => l.id),
      });
    }

    // Every line at zero means nothing was collected, so nothing may travel: the agent
    // would take the full COD for an empty parcel. One short line stays allowed, and the
    // seller is told.
    if (lines.length && lines.every((l) => weighedQty(sentById.get(l.id)) === 0)) {
      return res.status(400).json({
        error: 'Every item weighs zero, so this parcel cannot be verified. If nothing can be collected, reject the items with a reason.',
      });
    }

    // Nothing left to travel: the parcel ends here.
    if (rejected.length && !lines.length) {
      // It costs the seller the sale and their score, so it needs evidence. With nothing
      // there at all, there is nothing to photograph.
      if (rejected.some((l) => rejectCode(l) !== 'not_available') && !hasUsableProof(req.body)) {
        return res.status(400).json({
          error: 'Take a photo of the produce before rejecting the whole order.',
          reason: 'photo_required',
        });
      }
      let out;
      try {
        out = await rejectWholeParcel(order, rejected, rejectCode, req.user);
      } catch (e) {
        console.error(`Order ${order.id}: reject at collection failed:`, e.message);
        return res.status(500).json({ error: 'Could not reject this parcel. Please try again.' });
      }
      if (out.conflict) return conflictResponse(res);
      await storeProof(order, 'verify', req.body, req.user.id);
      return res.json({
        ok: true,
        message: 'Parcel rejected. The order is cancelled.',
        newStatus: 'Cancelled',
        ...(out.refund ? { refund: { amount_paise: out.refund.amount_paise, to: out.refund.to } } : {}),
      });
    }

    // Optional packing rating — a suggestion only (migration 066).
    const packing = req.body.packing_quality;
    if (packing !== undefined && packing !== null && packing !== '') {
      if (!PACKING_QUALITIES.includes(packing)) {
        return res.status(400).json({ error: "packing_quality must be 'good', 'fair' or 'poor'." });
      }
      extra.packing_quality = packing;
    }

    // Where the VCO verified/collected the order. This branch only ever produces
    // 'VCO Verified', so it is stored unconditionally (no gating needed).
    if (coords.coords) {
      extra.verified_lat = coords.coords.lat;
      extra.verified_lng = coords.coords.lng;
    }

    if (route !== undefined) {
      if (route !== 'direct' && route !== 'hub') {
        return res.status(400).json({ error: "route must be 'direct' or 'hub'." });
      }
      extra.route = route;
      extra.route_auto = route;
    }

    // On a HUB order the VCO also picks the DESTINATION hub the parcel transits to
    // (candidates + suggestion from GET /orders/:id/delivery-hubs). Absent/empty
    // leaves whatever was stamped at placement (from the consumer's taluk). A present
    // value must be a real hub — a bad id would be a Postgres FK 500, not a 400.
    // Either one may have been switched off since (HUB-11). The weighing must not be lost
    // to that, so the parcel goes to the next best hub and the VCO is told.
    const effectiveRoute = route || order.route || 'direct';
    const pickedHubId = req.body.delivery_hub_id || null;
    const destHubId = pickedHubId || (effectiveRoute === 'hub' ? order.delivery_hub_id : null);
    let hubSwap = null;
    if (destHubId) {
      const { data: destHub, error: destErr } = await supabase
        .from('hubs')
        .select('id, name, is_active')
        .eq('id', destHubId)
        .maybeSingle();
      if (destErr) {
        console.error('verify delivery_hub_id lookup failed:', destErr.message);
        return res.status(500).json({ error: 'Could not verify the destination hub.' });
      }
      if (!destHub && pickedHubId) return res.status(400).json({ error: 'That destination hub does not exist.' });
      if (pickedHubId) extra.delivery_hub_id = pickedHubId;
      if (destHub && destHub.is_active === false) {
        const { suggested_hub_id, hubs } = await suggestDeliveryHubs(supabase, deliveryPlace(order));
        const next = hubs.find((h) => h.id === suggested_hub_id);
        extra.delivery_hub_id = next ? next.id : null;
        hubSwap = next
          ? `${destHub.name} is switched off, so this parcel now goes to ${next.name}.`
          : `${destHub.name} is switched off and the district has no other hub, so this parcel has no destination hub.`;
      }
    }

    // The agent the VCO names — accept/decline (utils/agentAssignment). DIRECT: the
    // delivery agent (agent leg). HUB: the collection agent who carries it to the hub
    // (collection leg); the hub names the last-mile agent later. A Delivery Agent, a
    // can_deliver VCO (direct), or the verifying VCO themselves (accepted at once).
    // The agent must SERVE the order's region; out-of-region is a senior-admin call
    // via POST /assign, not here.
    const assignLeg = effectiveRoute === 'hub' ? 'collection' : 'agent';
    const pickedId = assignLeg === 'collection' ? collection_agent_id : agent_id;
    let assigned = null;
    let offDuty = null;
    if (pickedId) {
      const r = await loadAssignableAgent(pickedId, order, assignLeg, req.user);
      if (r.status) return res.status(r.status).json(r.body);
      if (r.serves && !r.serves.ok) {
        return res.status(400).json({ error: coverageBlockMessage(fullName(r.agent), r.serves), reason: r.serves.reason });
      }
      // Gone off duty since the VCO picked them (a verify can sit in the offline queue for
      // hours). The weighing still stands; only the agent has to be chosen again.
      if (r.onDuty) {
        assigned = r.agent;
        Object.assign(extra, assignFields(assignLeg, r.agent, req.user.id));
      } else {
        offDuty = r.agent;
      }
    }

    let taken = null;
    if (rejected.length) {
      taken = await takeOffRejected(order, rejected, rejectCode);
      if (taken.error) {
        console.error(`Order ${order.id}: taking off rejected items failed:`, taken.error);
        return res.status(500).json({ error: 'Could not reject those items. Please try again.' });
      }
      Object.assign(extra, taken.updates);
    }

    result = await advanceStage(order, `VCO ${req.user.fname}`, extra);

    if (hubSwap && !result.error && !result.conflict) {
      const { error: swapErr } = await supabase.from('order_history').insert({
        order_id: order.id, label: 'Hub changed', note: hubSwap,
      });
      if (swapErr) console.error(`Order ${order.id}: hub-changed history failed:`, swapErr.message);
      await notify(req.user.id, {
        type: 'hub_changed',
        title: 'Destination hub changed',
        body: `Order ${order.code}: ${hubSwap}`,
        data: { order_id: order.id, code: order.code },
      });
    }

    if (offDuty && !result.error && !result.conflict) {
      const { error: offErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label: 'Agent not assigned',
        note: `${fullName(offDuty)} is off duty, so this order still needs an agent.`,
      });
      if (offErr) console.error(`Order ${order.id}: off-duty history failed:`, offErr.message);
      await notify(req.user.id, {
        type: 'agent_job_released',
        title: 'Assign another agent',
        body: `Order ${order.code} is verified, but ${fullName(offDuty)} is off duty. Please pick another agent.`,
        data: { order_id: order.id, code: order.code, leg: assignLeg },
      });
      result.note = `${fullName(offDuty)} is off duty. Pick another agent.`;
    }

    if (taken) {
      if (result.error || result.conflict) await restoreLines(order, rejected);
      else await settleRejectedLines(order, rejected, rejectCode, taken, req.user);
    }

    if (!result.error && !result.conflict && assigned) {
      const self = assigned.id === req.user.id;
      const { error: histErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label:    assignLeg === 'collection' ? 'Collection Agent Assigned' : 'Agent Assigned',
        note:     self
          ? `VCO ${req.user.fname} is taking it ${assignLeg === 'collection' ? 'to the hub' : 'to the customer'} themselves.`
          : `${fullName(assigned)} assigned by VCO ${req.user.fname} — waiting for them to accept (${platform.dispatch.acceptWindowMin} min).`,
      });
      if (histErr) console.error(`Order ${order.id}: agent-assigned history entry failed:`, histErr.message);
      if (!self) await alertAssignedAgent(result.updated, assignLeg, assigned.id, `VCO ${req.user.fname}`);
      await alertReplacedAgent(order, assignLeg, assigned.id, req.user);
    }

    // Per-line verification the VCO recorded (weighed qty, checked above). Only after
    // a real advance, so a stale-replay conflict never writes item data.
    if (!result.error && !result.conflict && sentItems.length) {
      await applyItemVerification(order, lines, sentItems, req.user);
    }
    // The packing rating lands in the timeline so the seller and ops can read it.
    // Advisory: no notification, nothing changes because of it.
    if (!result.error && !result.conflict && extra.packing_quality) {
      const { error: packErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label: 'Packing check',
        note: `VCO ${req.user.fname} rated the packing ${extra.packing_quality} (suggestion only).`,
      });
      if (packErr) console.error(`Order ${order.id}: packing-check history failed:`, packErr.message);
    }
    // Optional collection proof photos, up to 3 (migration 060). Best-effort, never blocks.
    if (!result.error && !result.conflict) {
      await storeProof(order, 'verify', req.body, req.user.id);
    }
    // Was the VCO actually at the farm? Advisory note only (see flagOffSiteVerify).
    if (!result.error && !result.conflict && coords.coords) {
      await flagOffSiteVerify(order, coords.coords, `VCO ${req.user.fname}`);
    }

  // A verified order leaves the village. Where it goes next is the VCO's route
  // choice: DIRECT hands it to the assigned agent (→ Picked Up), HUB starts the
  // line-haul to the hub (→ In Transit). Either way the stage map does the work —
  // both land on index 3, they just spell it differently.
  } else if (status === 'VCO Verified') {
    const keepRoute = order.route || 'direct';
    // The pickup leaves the village with the agent named for it: the delivery agent
    // (direct) or the collection agent carrying it to the hub (hub). Another Delivery
    // Agent cannot take a parcel named for someone else. The named agent scanning it
    // — or the VCO handing it over in person — counts as acceptance. An unnamed
    // parcel is claimed by the Delivery Agent who scans it (accepted outright); the
    // hub last-mile agent is still named later, at the hub.
    const leg = keepRoute === 'hub' ? 'collection' : 'agent';
    const c = LEG_COLS[leg];
    if (!isAgent && adminRole !== 'VCO' && !isHubStaff(adminRole)) {
      return res.status(403).json({ error: 'Only the VCO, a Delivery Agent or hub staff can dispatch an order.' });
    }
    if (isAgent && order[c.id] && order[c.id] !== u.id) {
      return res.status(403).json({ error: `This order is assigned to ${order[c.name] || 'another Delivery Agent'}.` });
    }
    let claim = {};
    if (order[c.id]) {
      if (order[c.status] === 'pending') claim = acceptFields(leg);
    } else if (isAgent || (adminRole === 'VCO' && u.can_deliver)) {
      // Whoever can carry it and scans it takes custody.
      claim = assignFields(leg, u, u.id);
    } else if (leg === 'agent') {
      // A direct parcel needs a named carrier: this tap used to quietly make a VCO with
      // no delivery rights the delivery agent. A hub load may leave with nobody named.
      return res.status(400).json({ error: 'Assign a delivery agent before this order leaves the village.' });
    }
    result = await advanceStage(order, `Agent ${req.user.fname}`, {
      ...claim,
      route:      keepRoute,
      route_auto: order.route_auto || keepRoute,
    });

  // Hub check-in: In Transit → At Hub. The Hub Incharge ACCEPTING the parcel into
  // the hub is a custody event, so it is theirs alone — a delivery agent must not be
  // able to book a parcel into a hub they are not standing in.
  } else if (status === 'In Transit') {
    if (!isHubStaff(adminRole)) {
      return res.status(403).json({ error: 'Only the Hub Incharge or senior admins can receive orders at the hub.' });
    }
    if (await refuseOtherHub(req, res, order)) return;
    // What arrived, and in what state (HUB-04). After this the hub answers for it.
    const { data: hubLines, error: hubLinesErr } = await supabase
      .from('order_items').select('id, verified_qty').eq('order_id', order.id);
    if (hubLinesErr) {
      console.error(`Order ${order.id}: hub check item lookup failed:`, hubLinesErr.message);
      return res.status(500).json({ error: 'Could not load the items in this order. Please try again.' });
    }
    const check = readHubCheck(req.body, expectedItems(hubLines), {
      coords: coords.coords,
      hasPhoto: hasUsableProof(req.body),
    });
    if (check.error) return res.status(400).json({ error: check.error, reason: check.reason });
    result = await advanceStage(order, `Hub ${req.user.fname}`, { ...check.fields, next_hub_id: null });
    if (!result.error && !result.conflict) {
      await storeProof(order, 'hub', req.body, req.user.id);
      if (check.problem) await alertArrivalProblem(supabase, order, check.fields, req.user, order.delivery_hub_id);
    }
    // It came here without the last stop sending it on: close that stop, and say so.
    if (!result.error && !result.conflict && heldAt(order)) await closeSkippedStop(order);
    // The custody handover, on the record: who brought it in, who received it. After a
    // stop on the way, that was not the agent who collected it.
    if (!result.error && !result.conflict && order.collection_agent_name && !order.stop_hub_id) {
      const { error: hoErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label: 'Handed over at hub',
        note: `${order.collection_agent_name} handed the parcel to Hub ${req.user.fname}.`,
      });
      if (hoErr) console.error(`Order ${order.id}: hub handover history failed:`, hoErr.message);
    }

  // Last-mile pickup: At Hub → Picked Up. The Hub Incharge has already named the
  // agent via POST /assign (which does not move the status); this is that agent
  // taking physical custody. An unassigned parcel is claimed by whoever scans it,
  // matching the direct lane's behaviour.
  } else if (status === 'At Hub') {
    if (!isAgent && !isHubStaff(adminRole)) {
      return res.status(403).json({ error: 'Only the assigned Delivery Agent or hub staff can pick up from the hub.' });
    }
    if (!isAgent && (await refuseOtherHub(req, res, order))) return;
    // Guard the assignment: once a hub names an agent, another agent walking past
    // must not be able to take the parcel off them.
    if (isAgent && order.agent_id && order.agent_id !== u.id) {
      return res.status(403).json({ error: 'This order is assigned to another Delivery Agent.' });
    }

    // Taking it from the hub accepts a pending assignment; an unnamed parcel is
    // claimed by the scanner, accepted outright.
    const extra = order.agent_id
      ? order.agent_assign_status === 'pending' ? acceptFields('agent') : {}
      : assignFields('agent', u, u.id);
    // Where the parcel left the hub. This branch only ever produces 'Picked Up',
    // so it is stored unconditionally (like the VCO verify branch).
    if (coords.coords) {
      extra.dispatched_lat = coords.coords.lat;
      extra.dispatched_lng = coords.coords.lng;
    }
    result = await advanceStage(order, `Agent ${req.user.fname}`, extra);

  // The agent confirms the round has started: Picked Up → Out for Delivery.
  } else if (status === 'Picked Up') {
    if (order.agent_id !== u.id && !isHubStaff(adminRole) && !(isAgent && !order.agent_id)) {
      return res.status(403).json({ error: 'Only the assigned Delivery Agent or hub staff can update this order.' });
    }
    result = await advanceStage(order, `Agent ${req.user.fname}`);

  // Out for Delivery → Delivered. The only branch that reaches Delivered, so the
  // proof-of-delivery coordinates ride along here — and the soft delivery OTP.
  } else if (status === 'Out for Delivery') {
    // Closing a parcel records the handover and, on COD, the cash. Only the person
    // carrying it may do that, or hub staff on their behalf.
    if (order.agent_id !== u.id && !isHubStaff(adminRole) && !(isAgent && !order.agent_id)) {
      return res.status(403).json({ error: 'Only the assigned Delivery Agent or hub staff can deliver this order.' });
    }
    const provided = (req.body.delivery_code == null ? '' : String(req.body.delivery_code)).trim();
    const expected = (order.delivery_code == null ? '' : String(order.delivery_code)).trim();
    if (expected && provided && provided !== expected) {
      return res.status(400).json({
        error: 'That delivery code does not match. Check it with the customer, or take a proof photo instead.',
      });
    }
    // Owner decision DEC-08: every delivery proves itself, with the customer's code or
    // a proof photo. `needs: 'deliver'` tells the scan box to open the Deliver screen,
    // because a bare scan carries neither and skips the cash prompt. A photo is not
    // blocked for want of GPS, which a village doorstep often cannot give; the timeline
    // records that it is missing.
    const codeOk = !!(expected && provided === expected);
    if (expected && !codeOk && !hasUsableProof(req.body)) {
      return res.status(400).json({
        error: 'Enter the customer’s delivery code, or take a proof photo, to complete this delivery.',
        needs: 'deliver',
        order_id: order.id,
      });
    }
    result = await advanceStage(order, `Agent ${req.user.fname}`, {}, coords.coords);
    // Record HOW the delivery was confirmed, alongside the 'Delivered' row, so an
    // unverified close is visible in the timeline (mirrors the geofence note).
    if (!result.conflict && !result.error) {
      const verified = codeOk;
      const { error: otpErr } = await supabase.from('order_history').insert({
        order_id: order.id,
        label: verified ? 'OTP verified' : 'Not OTP-verified',
        note: verified
          ? 'Delivery confirmed with the customer’s OTP.'
          : `Delivered on a proof photo, without the customer’s code${coords.coords ? '.' : ' and with no location.'}`,
      });
      if (otpErr) console.error(`Order ${order.id}: delivery-OTP note failed:`, otpErr.message);
      // Optional proof-of-delivery photo (migration 060). Best-effort, never blocks.
      await storeProof(order, 'delivery', req.body, req.user.id);
    }

  } else {
    return res.status(400).json({
      error: `Cannot scan. Order is at stage "${order.status}". It must be Packed or later.`,
    });
  }

  if (result.conflict) return conflictResponse(res);
  if (result.error) return res.status(500).json({ error: result.error });

  res.json({ ok: true, message: `Order advanced to: ${result.newStatus}.`, newStatus: result.newStatus, ...(result.note ? { note: result.note } : {}) });
});

// ── POST /orders/:id/collection-failed  (VCO / senior admin) ─────────────────
// Body: { reason, note?, from_stage?, lat?, lng? }. The VCO went to collect a Packed parcel
// and came away with nothing. Records the visit, tells the seller, and leaves the order
// Packed for the next one. From the second visit the pickup hub is told too, since a parcel
// stuck at the farm needs someone to decide about it.
router.post('/:id/collection-failed', async (req, res) => {
  const u = req.user;
  if (u.admin_role !== 'VCO' && !isSeniorAdmin(u.admin_role)) {
    return res.status(403).json({ error: 'Only the VCO or senior admins can report a failed collection.' });
  }
  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (await refuseOutOfScope(req, res, order)) return;

  const { from_stage: fromStage, reason, note: rawNote } = req.body || {};
  // May replay late from the offline queue, so 409 (dropped), never a retry.
  if (order.status !== 'Packed' || (fromStage != null && fromStage !== order.stage)) {
    return res.status(409).json({
      error: `This order is now "${order.status}". Nothing was changed.`,
      currentStatus: order.status,
    });
  }
  if (!hasReason(NOT_READY_REASONS, reason)) {
    return res.status(400).json({ error: 'A valid reason is required.', reasons: Object.keys(NOT_READY_REASONS) });
  }
  const note = typeof rawNote === 'string' ? rawNote.trim().slice(0, 200) : '';

  const attempts = (order.collection_attempts || 0) + 1;
  const now = new Date().toISOString();
  // Guarded on the count too, so two taps are one visit.
  const { data: updated, error } = await supabase
    .from('orders')
    .update({
      collection_attempts: attempts,
      last_collection_failure: reason,
      last_collection_failure_at: now,
      collection_visit_from: null, // that visit is over
      collection_visit_to: null,
      updated_at: now,
    })
    .eq('id', order.id)
    .eq('status', 'Packed')
    .eq('collection_attempts', order.collection_attempts || 0)
    .select('id')
    .maybeSingle();
  if (error) {
    console.error(`Order ${order.id}: collection-failed update failed:`, error.message);
    return res.status(500).json({ error: 'Could not record the visit. Please try again.' });
  }
  if (!updated) return conflictResponse(res);

  const why = `${NOT_READY_REASONS[reason]}${note ? `: ${note}` : ''}`;
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Not collected',
    note: `Visit ${attempts} by VCO ${u.fname} — ${why}.`,
  });
  if (histErr) console.error(`Order ${order.id}: not-collected history failed:`, histErr.message);

  const data = { order_id: order.id, code: order.code || null, reason };
  const { data: lines, error: linesErr } = await supabase
    .from('order_items').select('farmer_id').eq('order_id', order.id);
  if (linesErr) console.error(`Order ${order.id}: not-collected seller lookup failed:`, linesErr.message);
  await notifyMany(sellerIdsOf(order, lines || []), {
    type: 'collection_failed',
    title: 'We came to collect your order',
    body: `${u.fname} could not collect order ${order.code} (${why}). Please keep it packed and ready for the next visit.`,
    data,
  });
  if (attempts >= 2) {
    const hub = await hubInchargeIds(supabase, order.pickup_hub_id);
    await notifyMany(hub.filter((id) => id !== u.id), {
      type: 'collection_failed',
      title: `Parcel not collected after ${attempts} visits`,
      body: `Order ${order.code}: ${why}. Call the seller, or cancel the order.`,
      data,
    });
  }

  res.json({ ok: true, message: 'Visit recorded.', attempts });
});

// ── Hub stops on the way (HUB-08) ─────────────────────────────────────────────
// Shared start of the three routes below: the order, and this person's right to act.
async function hubStopOrder(req, res) {
  if (!isHubStaff(req.user.admin_role)) {
    res.status(403).json({ error: 'Only hub staff or senior admins can do this.' });
    return null;
  }
  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return null;
  if (await refuseOutOfScope(req, res, order)) return null;
  if (order.status !== 'In Transit' || !order.delivery_hub_id) {
    res.status(409).json({
      error: `This order is now "${order.status}". Nothing was changed.`, currentStatus: order.status,
    });
    return null;
  }
  try {
    return { order, mine: await actingHubs(supabase, req.user) };
  } catch (e) {
    console.error(`Order ${order.id}: hub check failed:`, e.message);
    res.status(500).json({ error: 'Could not verify your hub. Please try again.' });
    return null;
  }
}

// The stop a parcel left without being sent on. Best-effort: the parcel has arrived.
async function closeSkippedStop(order) {
  const { error } = await supabase
    .from('hub_stops').update({ left_at: new Date().toISOString(), next_hub_id: order.delivery_hub_id })
    .eq('order_id', order.id).is('left_at', null);
  if (error) console.error(`Order ${order.id}: closing the last stop failed:`, error.message);
  const { error: he } = await supabase.from('order_history').insert({
    order_id: order.id, label: 'Hub scan missed', note: 'The hub before this one did not scan the parcel out.',
  });
  if (he) console.error(`Order ${order.id}: missed-scan history failed:`, he.message);
}

// POST /orders/:id/hub-stop — take a parcel in at a hub it passes through.
// Body: { hub_id, hub_check, proof_photo?, lat?, lng? }. The last hub uses /scan.
router.post('/:id/hub-stop', async (req, res) => {
  const ctx = await hubStopOrder(req, res);
  if (!ctx) return;
  const { order, mine } = ctx;
  const hubId = req.body && req.body.hub_id;
  if (hubId === order.delivery_hub_id) {
    return res.status(400).json({ error: 'This is the last hub for this parcel. Receive it there as usual.' });
  }
  if (heldAt(order)) {
    return res.status(409).json({ error: 'Another hub still has this parcel. It must send it on first.' });
  }
  if (!hubId || !receivingHubs(order).includes(hubId)) {
    return res.status(400).json({ error: 'This parcel was not sent to that hub.' });
  }
  if (mine && !mine.includes(hubId)) return res.status(403).json({ error: 'This parcel is bound for a different hub.' });

  const coords = parseScanCoords(req.body);
  if (coords.error) return res.status(400).json({ error: coords.error });
  const [hub, lines] = await Promise.all([
    supabase.from('hubs').select('id, name').eq('id', hubId).maybeSingle(),
    supabase.from('order_items').select('id, verified_qty').eq('order_id', order.id),
  ]);
  if (hub.error || lines.error || !hub.data) {
    console.error(`Order ${order.id}: hub stop lookup failed:`, (hub.error || lines.error || { message: 'no hub' }).message);
    return res.status(500).json({ error: 'Could not load this parcel. Please try again.' });
  }
  const check = readHubCheck(req.body, expectedItems(lines.data), {
    coords: coords.coords, hasPhoto: hasUsableProof(req.body),
  });
  if (check.error) return res.status(400).json({ error: check.error, reason: check.reason });

  // The record first, then the move: a parcel must not be at a hub with no check behind it.
  const f = check.fields;
  const { data: stop, error: stopErr } = await supabase.from('hub_stops').insert({
    order_id: order.id, hub_id: hubId, arrived_at: f.hub_received_at, arrived_by: req.user.id,
    items_received: f.hub_items_received, items_expected: f.hub_items_expected,
    condition: f.hub_condition, note: f.hub_note, lat: f.hub_lat ?? null, lng: f.hub_lng ?? null,
  }).select('id').single();
  if (stopErr) {
    console.error(`Order ${order.id}: hub stop insert failed:`, stopErr.message);
    return res.status(500).json({ error: 'Could not receive this parcel. Please try again.' });
  }
  const { data: moved, error: moveErr } = await pinStop(
    supabase.from('orders').update({
      stop_hub_id: hubId, stop_left_at: null, next_hub_id: null, updated_at: new Date().toISOString(),
    }), order,
  ).select('id').maybeSingle();
  if (moveErr || !moved) {
    const { error: undoErr } = await supabase.from('hub_stops').delete().eq('id', stop.id);
    if (undoErr) console.error(`Order ${order.id}: undoing hub stop ${stop.id} failed:`, undoErr.message);
    if (!moveErr) return conflictResponse(res);
    console.error(`Order ${order.id}: hub stop update failed:`, moveErr.message);
    return res.status(500).json({ error: 'Could not receive this parcel. Please try again.' });
  }

  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id, label: 'Reached a hub', note: `Received at ${hub.data.name} by Hub ${req.user.fname}.`,
  });
  if (histErr) console.error(`Order ${order.id}: hub stop history failed:`, histErr.message);
  await storeProof(order, 'hub', req.body, req.user.id);
  if (check.problem) await alertArrivalProblem(supabase, order, f, req.user, hubId);
  res.json({ ok: true, message: `Received at ${hub.data.name}.` });
});

// GET /orders/:id/next-hubs — where the hub holding this parcel can send it.
router.get('/:id/next-hubs', async (req, res) => {
  const ctx = await hubStopOrder(req, res);
  if (!ctx) return;
  try {
    res.json({ hubs: await nextHubs(supabase, ctx.order) });
  } catch (e) {
    console.error(`Order ${ctx.order.id}: next hubs failed:`, e.message);
    res.status(500).json({ error: 'Could not load the hubs. Please try again.' });
  }
});

// POST /orders/:id/hub-depart — send it on. Body: { hub_id }, one of next-hubs.
router.post('/:id/hub-depart', async (req, res) => {
  const ctx = await hubStopOrder(req, res);
  if (!ctx) return;
  const { order, mine } = ctx;
  const from = heldAt(order);
  if (!from) return res.status(409).json({ error: 'This parcel is not at a hub now. Nothing was changed.' });
  if (mine && !mine.includes(from)) return res.status(403).json({ error: 'This parcel is at a different hub.' });

  let next;
  try {
    next = (await nextHubs(supabase, order)).find((h) => h.id === (req.body && req.body.hub_id));
  } catch (e) {
    console.error(`Order ${order.id}: next hubs failed:`, e.message);
    return res.status(500).json({ error: 'Could not load the hubs. Please try again.' });
  }
  if (!next) return res.status(400).json({ error: 'Choose the hub this parcel is going to.' });

  const now = new Date().toISOString();
  const { data: moved, error } = await pinStop(
    supabase.from('orders').update({ stop_left_at: now, next_hub_id: next.id, updated_at: now }), order,
  ).select('id').maybeSingle();
  if (error) {
    console.error(`Order ${order.id}: hub depart failed:`, error.message);
    return res.status(500).json({ error: 'Could not send this parcel on. Please try again.' });
  }
  if (!moved) return conflictResponse(res);

  const { error: stopErr } = await supabase
    .from('hub_stops').update({ left_at: now, left_by: req.user.id, next_hub_id: next.id })
    .eq('order_id', order.id).eq('hub_id', from).is('left_at', null);
  if (stopErr) console.error(`Order ${order.id}: closing hub stop failed:`, stopErr.message);
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id, label: 'Left a hub', note: `Sent on to ${next.name} by Hub ${req.user.fname}.`,
  });
  if (histErr) console.error(`Order ${order.id}: hub depart history failed:`, histErr.message);
  await notifyMany((await hubInchargeIds(supabase, next.id)).filter((id) => id !== req.user.id), {
    type: 'hub_parcel_coming',
    title: 'A parcel is on its way to your hub',
    body: `Order ${order.code} was sent to ${next.name}. Receive it in the Hub queue when it arrives.`,
    data: { order_id: order.id, code: order.code },
  });
  res.json({ ok: true, message: `Sent on to ${next.name}.` });
});

// ── POST /orders/collection-visit  (VCO) ─────────────────────────────────────
// Tell the sellers of a village when their parcels will be collected (SEL-20).
// Body: { order_ids, from, to }; null times take the promise back.
router.post('/collection-visit', async (req, res) => {
  const u = req.user;
  if (u.admin_role !== 'VCO') {
    return res.status(403).json({ error: 'Only a VCO can set a collection time.' });
  }
  const visit = parseVisit(req.body);
  if (visit.error) return res.status(400).json({ error: visit.error });

  let result;
  try {
    result = await saveVisit(supabase, u, visit);
  } catch (e) {
    console.error(`VCO ${u.id}: collection visit failed:`, e.message);
    return res.status(500).json({ error: 'Could not save the collection time. Please try again.' });
  }
  if (!result.saved) {
    return res.status(409).json({ error: 'These orders are no longer waiting for your collection.' });
  }

  const when = visit.from && visitText(visit.from, visit.to);
  await Promise.all([...result.sellers].map(([sellerId, orders]) => {
    const what = orders.length === 1 ? `order ${orders[0].code}` : `${orders.length} orders`;
    return notify(sellerId, {
      type: 'collection_visit',
      title: when ? `Collection ${when}` : 'Collection time cancelled',
      body: when
        ? `${u.fname} will come to collect ${what}. Please keep everything packed and ready.`
        : `${u.fname} cannot come at the time given for ${what}. You will be told the new time.`,
      data: { order_id: orders[0].id, code: orders[0].code || null },
    });
  }));
  res.json({ ok: true, saved: result.saved, sellers_told: result.sellers.size });
});

// ── POST /orders/:id/delivery-failed  (Delivery Agent / hub / admin) ──────────
// A delivery attempt that could NOT be completed at the door. Unlike a scan this
// does not advance the stage — a failure is an exception, not a forward step. It
// records the attempt (count + reason + timeline row), tells the customer, and
// leaves the parcel Out for Delivery so it can be retried or reassigned.
//
// The canonical reasons the field picks from. Free text goes in `note`.
const DELIVERY_FAILURE_REASONS = {
  customer_unreachable: 'Customer unreachable',
  customer_absent: 'Customer not available',
  address_incorrect: 'Address wrong or not found',
  customer_refused: 'Customer refused the order',
  rescheduled: 'Customer asked to deliver later',
  other: 'Other',
};

router.post('/:id/delivery-failed', async (req, res) => {
  const u = req.user;

  if (u.role === 'consumer' || u.role === 'farmer') {
    return res.status(403).json({ error: 'Consumers and farmers cannot report a failed delivery.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (await refuseOutOfScope(req, res, order)) return;

  // A failure only makes sense during the delivery run — the parcel must be out with
  // an agent. Before that there is no attempt to fail.
  if (order.status !== 'Out for Delivery') {
    return res.status(400).json({
      error: `Only an order that is Out for Delivery can be marked failed. This one is "${order.status}".`,
    });
  }

  const adminRole = u.admin_role;
  const isAgent = adminRole === 'Delivery Agent';
  // The assigned agent owns their own attempts; hub staff / senior admins may record
  // one on anyone's behalf. Another agent must not close out a parcel that is not theirs.
  if (isAgent && order.agent_id && order.agent_id !== u.id) {
    return res.status(403).json({ error: 'This order is assigned to another Delivery Agent.' });
  }
  if (!isAgent && !isHubStaff(adminRole)) {
    return res.status(403).json({ error: 'Only the assigned Delivery Agent or hub staff can report a failed delivery.' });
  }

  // Same stale-replay guard as a scan: a doorstep is where signal dies, so this is
  // queueable offline and may replay late. If the order has moved on, refuse (409) so
  // the queue drops it rather than recording a failure against a delivered order.
  const { from_stage: fromStage, reason, note: rawNote } = req.body || {};
  if (fromStage !== undefined && fromStage !== null) {
    if (!Number.isInteger(fromStage)) {
      return res.status(400).json({ error: 'from_stage must be an integer.' });
    }
    if (fromStage !== order.stage) {
      return res.status(409).json({
        error: `This order has already moved on — it is now "${order.status}". Nothing was changed.`,
        currentStage: order.stage,
        currentStatus: order.status,
      });
    }
  }

  if (!reason || !Object.prototype.hasOwnProperty.call(DELIVERY_FAILURE_REASONS, reason)) {
    return res.status(400).json({
      error: 'A valid reason is required.',
      reasons: Object.keys(DELIVERY_FAILURE_REASONS),
    });
  }
  const note = rawNote == null ? '' : String(rawNote).trim().slice(0, 500);

  // Where the attempt happened, if the device shared it. Best-effort — never blocks.
  const coords = parseScanCoords(req.body);
  if (coords.error) return res.status(400).json({ error: coords.error });

  const attempts = (order.delivery_attempts || 0) + 1;
  const now = new Date().toISOString();

  // Compare-and-swap on BOTH stage and status: if a genuine delivery landed between
  // our read and this write, the row no longer matches and we report the conflict
  // rather than stamping a failure onto a delivered order.
  const { data: updated, error } = await supabase
    .from('orders')
    .update({
      delivery_attempts: attempts,
      last_failure_reason: reason,
      last_failure_at: now,
      updated_at: now,
    })
    .eq('id', order.id)
    .eq('stage', order.stage)
    .eq('status', 'Out for Delivery')
    .select()
    .maybeSingle();

  if (error) {
    console.error(`Order ${order.id}: delivery-failed update failed:`, error.message);
    return res.status(500).json({ error: 'Could not record the failed delivery.' });
  }
  if (!updated) return conflictResponse(res);

  const reasonLabel = DELIVERY_FAILURE_REASONS[reason];
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Delivery attempt failed',
    note: `Attempt ${attempts} failed — ${reasonLabel}${note ? `: ${note}` : ''} (by Agent ${u.fname}).`,
  });
  if (histErr) console.error(`Order ${order.id}: delivery-failed history entry failed:`, histErr.message);

  // A failed delivery is a critical customer-facing event (plan Section K). Tell the
  // buyer so they know the attempt happened and a retry is coming. Best-effort.
  if (order.consumer_id) {
    const label = order.code || 'your order';
    notify(order.consumer_id, {
      type: 'delivery_failed',
      title: 'Delivery attempt failed',
      body: `We tried to deliver ${label} but couldn’t complete it (${reasonLabel}). We’ll try again soon.`,
      data: { order_id: order.id, code: order.code || null, reason },
    });
  }

  res.json({
    ok: true,
    message: 'Failed delivery recorded.',
    attempts,
    reason,
  });
});

// ── GET /orders/:id/proofs  (owner / staff) ──────────────────────────────────
// The field proof photos for an order (migration 060). Read on demand only — the
// heavy data URIs never ride the queue list. A consumer sees their own order's
// proofs; any staff member (agents included, who are role 'admin') sees them.
router.get('/:id/proofs', async (req, res) => {
  const u = req.user;
  if (u.role === 'farmer') {
    return res.status(403).json({ error: 'Not authorised to view delivery proofs.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;

  if (u.role === 'consumer' && order.consumer_id !== u.id) {
    return res.status(403).json({ error: 'You can only view your own order.' });
  }
  if (u.role !== 'consumer' && (await refuseOutOfScope(req, res, order))) return;

  const { data: proofs, error } = await supabase
    .from('order_proofs')
    .select('id, kind, image, lat, lng, created_at')
    .eq('order_id', order.id)
    // The hub's own arrival photo is a staff record, not part of the buyer's delivery.
    .in('kind', u.role === 'consumer' ? ['verify', 'delivery'] : ['verify', 'delivery', 'hub'])
    .order('created_at', { ascending: false });
  if (error) {
    console.error(`Order ${order.id}: proofs lookup failed:`, error.message);
    return res.status(500).json({ error: 'Could not load the proofs.' });
  }
  res.json({ proofs: proofs || [] });
});

// ── PATCH /orders/:id/route  (Delivery Agent or Admin) ───────────────────────
router.patch('/:id/route', async (req, res) => {
  const u = req.user;
  // Rerouting hub↔direct is a Delivery Assignment edit by Admin or hub staff. A Delivery
  // Agent holds that cell for their own jobs, which does not extend to rerouting one.
  const canReroute = can(u, 'delivery_assignment', 'edit') && u.admin_role !== 'Delivery Agent';

  if (!canReroute) {
    return res.status(403).json({ error: 'Only the Hub Incharge or Admin can override the route.' });
  }

  const { route } = req.body;
  if (!['hub', 'direct'].includes(route)) {
    return res.status(400).json({ error: 'route must be "hub" or "direct".' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (await refuseOutOfScope(req, res, order)) return;

  // Route can only be changed before Out for Delivery
  const currentStatus = order.status;
  if (['Out for Delivery', 'Delivered'].includes(currentStatus)) {
    return res.status(400).json({ error: 'Route cannot be changed once the order is out for delivery.' });
  }

  // `stage` is an INDEX INTO THE ROUTE'S OWN MAP, and the two maps disagree about
  // what a given index means ('Picked Up' is 3 on direct, 5 on hub). Writing `route`
  // alone would therefore leave the stage pointing at a different status than the one
  // the order is actually in — silently relabelling it without anything moving. So
  // re-derive the stage from the CURRENT STATUS in the target map, and refuse when
  // that status has no counterpart there (an At Hub order cannot become direct).
  const targetMap = STAGE_MAP[route];
  const remappedStage = targetMap.indexOf(currentStatus);
  if (remappedStage === -1) {
    return res.status(400).json({
      error: `An order at "${currentStatus}" cannot be switched to the ${route} route.`,
    });
  }

  // Recalculate ETA: direct = +2h, hub = +4h from now
  const etaHours = route === 'hub' ? 4 : 2;
  const eta_ts = new Date(Date.now() + etaHours * 60 * 60 * 1000).toISOString();

  const { data: updated, error } = await supabase
    .from('orders')
    .update({ route, stage: remappedStage, eta_ts, updated_at: new Date().toISOString() })
    .eq('id', order.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: 'Could not update route.' });

  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Route Updated',
    note: `Route changed to "${route}" by ${req.user.fname}. ETA recalculated to +${etaHours}h.`,
  });
  if (histErr) console.error(`Order ${order.id}: route-update history entry failed:`, histErr.message);

  res.json({ ok: true, message: `Route set to "${route}". ETA updated.`, order: updated });
});

// ── POST /orders/:id/advance  (Admin only — manual override) ──────────────────
router.post('/:id/advance', async (req, res) => {
  if (!canOverrideStatus(req.user)) {
    return res.status(403).json({ error: 'Only Head Office or a District Manager can manually advance an order.' });
  }

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  if (await refuseOutOfScope(req, res, order)) return;
  // A delivery proves itself on /scan. This shortcut must not mark one done, or COD paid.
  if (statusForStage(resolveRoute(order), order.stage + 1) === 'Delivered') {
    return res.status(400).json({ error: 'Complete a delivery from the Deliver screen, not by advancing it.' });
  }

  const { updated, error, conflict } = await advanceStage(
    order,
    `Admin ${req.user.fname} (${req.user.admin_role}) — manual override`
  );
  if (conflict) return conflictResponse(res);
  if (error) return res.status(400).json({ error });

  res.json({ ok: true, message: `Order advanced to: ${updated.status}.`, newStatus: updated.status, order: updated });
});

// ── POST /orders/:id/status  (Senior admin — set order to ANY status) ─────────
// Unlike /advance (one step forward), this SETS the order to any status in its
// route's stage map — forward, backward, or a jump. A last-resort correction tool
// for when the physical flow and the record diverge. Restricted to senior admins,
// audited in the timeline, and it touches the delivery/pickup stamps to match the
// target so the record stays internally consistent.
router.post('/:id/status', async (req, res) => {
  // Setting an order to ANY status overrides the record of what physically happened,
  // so it needs a named senior role and a stated reason (owner decision DEC-13). It
  // used to ride on delivery_assignment 'assign', which a Hub Incharge holds in order
  // to name agents.
  if (!canOverrideStatus(req.user)) {
    return res.status(403).json({ error: 'Only Head Office or a District Manager can manually set an order status.' });
  }

  const target = req.body?.status;
  if (!target || typeof target !== 'string') {
    return res.status(400).json({ error: 'A target status is required.' });
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
  if (!reason) return res.status(400).json({ error: 'Give a reason for changing this order by hand.' });

  // maybeSingle, not fetchActiveOrder: this tool must reach a Delivered order too
  // (the point is to correct/reverse one). A cancelled order stays off-limits —
  // cancellation is a separate, terminal lifecycle, not a stage on this map.
  const { data: order, error: fErr } = await supabase
    .from('orders')
    .select('*')
    .eq('id', req.params.id)
    .maybeSingle();
  if (fErr) return res.status(500).json({ error: 'Could not load order.' });
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.cancelled) return res.status(400).json({ error: 'Order is cancelled.' });
  // A container has no status of its own to set — it reports what its parcels are
  // doing. Setting one here would be overwritten by the next rollup anyway.
  if (isSplitParent(order)) {
    return res.status(400).json({
      error: 'This order is split across several sellers. Set the status on the individual part instead — ' +
             'the overall order follows its parts.',
    });
  }
  if (await refuseOutOfScope(req, res, order)) return;

  const route = resolveRoute(order);
  const map = STAGE_MAP[route] || STAGE_MAP.direct;
  const newStage = map.indexOf(target);
  if (newStage === -1) {
    return res
      .status(400)
      .json({ error: `"${target}" is not a valid status for this order's ${route} route.` });
  }
  if (newStage === order.stage) {
    return res.status(400).json({ error: `Order is already "${target}".` });
  }

  const now = new Date().toISOString();
  const delivering = target === 'Delivered';
  const wasDelivered = order.status === 'Delivered';

  // Undoing a delivery would leave the seller's payout standing for goods that were
  // never handed over. Finance has to clear it first.
  if (wasDelivered && !delivering) {
    const { data: paid, error: payErr } = await supabase
      .from('payouts').select('id').eq('order_id', order.id).limit(1);
    if (payErr) return res.status(500).json({ error: 'Could not check this order’s payout.' });
    if (paid && paid.length) {
      return res.status(409).json({ error: 'This order has a seller payout. Finance must clear it before the delivery is undone.' });
    }
  }

  const updates = {
    stage: newStage,
    status: target,
    updated_at: now,
    // Landing ON delivered stamps the time. Money is never touched here: an override
    // records what someone says happened, and cash is reconciled separately.
    ...(delivering ? { delivered_at: now } : {}),
    ...(target === 'Picked Up' ? { picked_up_at: now } : {}),
    // Reversing OUT of delivered must not leave a stale delivery stamp/geo behind.
    ...(wasDelivered && !delivering
      ? { delivered_at: null, delivered_lat: null, delivered_lng: null, delivery_distance_m: null }
      : {}),
  };
  // Moved back to where it waits for its agent: give them a fresh pickup window.
  Object.assign(updates, pickupClockFields({ ...order, ...updates }));

  const { data: updated, error } = await supabase
    .from('orders')
    .update(updates)
    .eq('id', order.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });

  const actor = `${req.user.fname} (${req.user.admin_role})`;
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: target,
    note: `Status set to "${target}" (from "${order.status}") by ${actor} — manual override: ${reason}`,
  });
  if (histErr) console.error(`Order ${order.id}: manual status history entry failed:`, histErr.message);

  // An override on one parcel changes what the customer's order reads overall —
  // including backwards, which is the point of this tool.
  await rollupToParent(order.parent_order_id);

  res.json({ ok: true, message: `Order set to: ${target}.`, newStatus: target, order: updated });
});

// ── POST /orders/:id/assign  (Admin only — assign / reassign delivery agent) ──
router.post('/:id/assign', async (req, res) => {
  const { agent_id, force } = req.body;
  if (!agent_id) return res.status(400).json({ error: 'agent_id is required.' });

  // Load the order first so the agent can be checked against its region. The old
  // path updated blind (one round trip) and so could stamp a wrong-region agent.
  const { data: order, error: oe } = await supabase
    .from('orders')
    .select(
      'id, code, status, cancelled, consumer_name, consumer_id, seller_id, district, village, delivery_village, delivery_address, route, ' +
        'verified_lat, verified_lng, delivery_hub_id, pickup_hub_id, ' +
        'agent_id, agent_name, agent_assign_status, collection_agent_id, collection_agent_name, collection_assign_status',
    )
    .eq('id', req.params.id)
    .maybeSingle();
  if (oe) return res.status(500).json({ error: 'Could not load order.' });
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (isSplitParent(order)) {
    return res.status(404).json({
      error: 'This is a multi-seller order — assign an agent to each part instead.',
    });
  }

  if (order.cancelled) return res.status(400).json({ error: 'Order is cancelled.' });

  // Who may (re)assign: the assignment permission (Hub Incharge, senior admins), or
  // a VCO re-picking the pickup agent of a verified order still waiting in their
  // village (e.g. after a decline or a timeout) — the same choice they made at verify.
  const leg = legForOrder(order);
  const vcoRepick = req.user.admin_role === 'VCO' && order.status === 'VCO Verified';
  if (!vcoRepick && !can(req.user, 'delivery_assignment', 'assign')) {
    return res.status(403).json({ error: 'Delivery assignment permission required to assign agents.' });
  }
  if (await refuseOutOfScope(req, res, order)) return;
  // Once hub-bound, only the hub the parcel is going to names the last-mile agent.
  if (isHubLastMile(order) && (await refuseOtherHub(req, res, order))) return;

  // Once collected, someone is physically holding it. Renaming the agent would put the
  // parcel, and any COD cash, on a person who never had it.
  if (AFTER_PICKUP.includes(order.status)) {
    return res.status(409).json({
      error: order.status === 'Delivered'
        ? 'This order is already delivered.'
        : `${order.agent_name || 'The agent'} already has this parcel, so it cannot be given to another agent. ` +
          'If it has come back, a District Manager must first set the status back.',
      currentStatus: order.status,
    });
  }

  const r = await loadAssignableAgent(agent_id, order, leg, req.user);
  if (r.status) return res.status(r.status).json(r.body);
  const agent = r.agent;
  const agentName = fullName(agent);

  // Region accountability. `agentServesOrder` also folds in the role check
  // (reason:'role'), so this replaces the old delivery-capable-role gate. A
  // false result is a hard 400 unless a senior admin explicitly overrides it —
  // that override is logged, so an out-of-region assignment is never silent.
  const serves = r.serves || { ok: true };
  const override = force === true && isSeniorAdmin(req.user.admin_role);
  if (!serves.ok && serves.reason === 'role') {
    return res.status(400).json({ error: coverageBlockMessage(agentName, serves) });
  }
  if (!serves.ok && !override) {
    return res.status(400).json({
      error: coverageBlockMessage(agentName, serves),
      reason: serves.reason,
      can_override: isSeniorAdmin(req.user.admin_role),
    });
  }
  if (!r.onDuty && !override) {
    return res.status(400).json({
      error: `${agentName} is off duty. Ask them to check in, or pick another agent.`,
      reason: 'off_duty',
      can_override: isSeniorAdmin(req.user.admin_role),
    });
  }
  const overrode = !serves.ok && override;

  const { data: updated, error: ue } = await supabase
    .from('orders')
    .update({ ...assignFields(leg, agent, req.user.id), updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    // No agent carries a container. Each parcel of a split order gets its own
    // agent — often a different one, since they start in different villages.
    // Filtering here rather than fetching first keeps it one round trip; a parent
    // matches nothing and falls into the 404 below.
    .neq('route', SPLIT_ROUTE)
    // Still where we read it: a pickup scan that landed meanwhile wins.
    .eq('status', order.status)
    .select()
    .maybeSingle();

  if (ue) return res.status(500).json({ error: ue.message });
  if (!updated) return conflictResponse(res);

  // Log assignment in order history — an out-of-region override is called out
  // explicitly so the record answers "who assigned this, and did they know?".
  const overrideNote = overrode
    ? ` — OUT-OF-REGION OVERRIDE (${serves.reason}): agent serves ${serves.agentRegion || 'another area'}`
    : r.onDuty ? '' : ' — while off duty (override)';
  const c = LEG_COLS[leg];
  const replaced = order[c.id] && order[c.id] !== agent.id ? ` (replacing ${order[c.name] || 'the previous agent'})` : '';
  const { error: histErr } = await supabase.from('order_history').insert({
    order_id: req.params.id,
    label:    overrode ? 'Agent Assigned (override)' : leg === 'collection' ? 'Collection Agent Assigned' : 'Agent Assigned',
    note:     `${agentName} assigned by ${req.user.fname} (${req.user.admin_role})${replaced}${overrideNote}`,
    ts:       new Date().toISOString(),
  });
  if (histErr) console.error(`Order ${req.params.id}: agent-assigned history entry failed:`, histErr.message);
  if (agent.id !== req.user.id) {
    await alertAssignedAgent(updated, leg, agent.id, `${req.user.admin_role} ${req.user.fname}`);
  }
  await alertReplacedAgent(order, leg, agent.id, req.user);

  res.json({
    message: `Agent ${agentName} assigned.${overrode ? ' (out-of-region override logged)' : ''}`,
    order: updated,
    leg,
    ...(overrode ? { override: true } : {}),
  });
});

// ── POST /orders/:id/agent-response  (the named agent — accept / decline) ────
// Body: { accept: boolean, reason? }. Only the agent holding a PENDING assignment
// on this order may answer. Accept locks it in; decline clears the leg so the
// assigner (told either way) can pick someone else. On the hub route an accepted
// collection also tells the receiving Hub Incharge who is bringing it.
router.post('/:id/agent-response', async (req, res) => {
  const { accept, reason } = req.body || {};
  if (typeof accept !== 'boolean') return res.status(400).json({ error: 'accept must be true or false.' });

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  const leg = pendingLegFor(order, req.user.id);
  if (!leg) {
    return res.status(409).json({ error: 'This job is no longer waiting for you — it may have expired or been reassigned.' });
  }
  const c = LEG_COLS[leg];
  const now = new Date().toISOString();

  // CAS on "still pending for me": a sweep expiry or a reassignment that landed
  // first wins, and this answer is refused rather than resurrecting the job.
  const { data: updated, error: ue } = await supabase
    .from('orders')
    .update({
      ...(accept
        ? { ...acceptFields(leg), ...pickupClockFields({ ...order, ...acceptFields(leg) }) }
        : clearFields(leg)),
      updated_at: now,
    })
    .eq('id', order.id)
    .eq(c.id, req.user.id)
    .eq(c.status, 'pending')
    .select()
    .maybeSingle();
  if (ue) return res.status(500).json({ error: 'Could not record your answer. Please try again.' });
  if (!updated) {
    return res.status(409).json({ error: 'This job is no longer waiting for you — it may have expired or been reassigned.' });
  }

  const me = fullName(req.user);
  const why = !accept && typeof reason === 'string' && reason.trim() ? ` — "${reason.trim().slice(0, 200)}"` : '';
  const { error: he } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: accept ? 'Agent Accepted' : 'Agent Declined',
    note: accept
      ? `${me} accepted the ${leg === 'collection' ? 'collection to the hub' : 'delivery'}.`
      : `${me} declined the ${leg === 'collection' ? 'collection to the hub' : 'delivery'}${why}.`,
  });
  if (he) console.error(`Order ${order.id}: agent-response history failed:`, he.message);

  if (order[c.by]) {
    await notify(order[c.by], accept
      ? {
          type: 'agent_job_accepted',
          title: 'Agent accepted',
          body: `${me} accepted order ${order.code}.`,
          data: { order_id: order.id, code: order.code, leg },
        }
      : {
          type: 'agent_job_declined',
          title: 'Agent declined — assign another',
          body: `${me} declined order ${order.code}${why}. Please assign another agent.`,
          data: { order_id: order.id, code: order.code, leg },
        });
  }
  if (accept && leg === 'collection') {
    const ids = await hubInchargeIdsFor(order);
    if (ids.length) {
      await notifyMany(ids, {
        type: 'inbound_order',
        title: 'Parcel on its way to your hub',
        body: `${me} is bringing order ${order.code} from the VCO in ${order.village || 'the village'}.`,
        data: { order_id: order.id, code: order.code },
      });
    }
  }

  res.json({ message: accept ? 'Job accepted.' : 'Job declined.', order: updated, leg });
});

// ── POST /orders/:id/release  (the agent — hand back an accepted job) ────────
// Body: { reason, note? }. Until the parcel is collected, the agent who accepted it can
// give it back; the leg empties and the assigner is asked to pick someone else. After
// pickup they hold the goods, so this is refused.
router.post('/:id/release', async (req, res) => {
  const { reason, note: rawNote } = req.body || {};
  if (!reason || !Object.prototype.hasOwnProperty.call(RELEASE_REASONS, reason)) {
    return res.status(400).json({ error: 'A valid reason is required.', reasons: Object.keys(RELEASE_REASONS) });
  }
  const note = typeof rawNote === 'string' ? rawNote.trim().slice(0, 200) : '';

  const order = await fetchActiveOrder(req.params.id, res);
  if (!order) return;
  const leg = releasableLegFor(order, req.user.id);
  if (!leg) {
    return res.status(409).json({
      error: 'You cannot hand this job back. Either it is not yours, or you have already collected the parcel.',
    });
  }
  const c = LEG_COLS[leg];

  // Still mine and still uncollected: a pickup or a reassignment that landed first wins.
  const { data: updated, error: ue } = await supabase
    .from('orders')
    .update({ ...clearFields(leg), updated_at: new Date().toISOString() })
    .eq('id', order.id)
    .eq('status', order.status)
    .eq(c.id, req.user.id)
    .select()
    .maybeSingle();
  if (ue) return res.status(500).json({ error: 'Could not hand the job back. Please try again.' });
  if (!updated) return conflictResponse(res);

  const me = fullName(req.user);
  const why = `${RELEASE_REASONS[reason]}${note ? `: ${note}` : ''}`;
  const { error: he } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Agent Handed Back',
    note: `${me} handed back the ${leg === 'collection' ? 'collection to the hub' : 'delivery'} — ${why}.`,
  });
  if (he) console.error(`Order ${order.id}: release history failed:`, he.message);

  // Whoever assigned it re-picks. With no assigner on record (older jobs), the hub does.
  const tell = order[c.by] ? [order[c.by]] : await hubInchargeIdsFor(order);
  const others = tell.filter((id) => id !== req.user.id);
  if (others.length) {
    await notifyMany(others, {
      type: 'agent_job_released',
      title: 'Job handed back — assign another',
      body: `${me} cannot collect order ${order.code} (${why}). Please assign another agent.`,
      data: { order_id: order.id, code: order.code, leg },
    });
  }

  res.json({ message: 'Job handed back.', order: updated, leg });
});

// ── GET /orders/:id/eligible-agents  (VCO/admin — agents to assign) ───────────
// Returns Delivery Agents whose service villages cover the relevant village.
// `leg=collection` (default) matches the order's fulfilment village (farmer side);
// `leg=delivery` matches the consumer's delivery village (hub → doorstep).
router.get('/:id/eligible-agents', async (req, res) => {
  // Both roles that name an agent may list them: a VCO at verify time (via /scan —
  // a role check; VCOs hold delivery_assignment view/create, not 'assign'), and a
  // Hub Incharge / senior admin via /assign (the RBAC 'assign' permission). Guarding
  // on 'assign' alone 403'd the VCO verify picker — which is why this allows VCO too.
  if (req.user.admin_role !== 'VCO' && !can(req.user, 'delivery_assignment', 'assign')) {
    return res.status(403).json({ error: 'Delivery assignment permission required.' });
  }

  const { data: order, error: oe } = await supabase
    .from('orders')
    .select(
      'id, status, route, village, delivery_village, district, delivery_address, delivered_lat, ' +
        'delivered_lng, verified_lat, verified_lng, pickup_hub_id, delivery_hub_id',
    )
    .eq('id', req.params.id)
    .single();
  if (oe || !order) return res.status(404).json({ error: 'Order not found.' });

  // Distance is measured from where the agent COLLECTS: the hub for a last-mile
  // pickup there, else the VCO's verify fix / the seller's farm pin. A caller may
  // send its own fix (?lat=&lng= — the VCO's device at verify, before verified_lat
  // exists). It used to be the customer's address, which ranked agents by how near
  // they lived to the drop, not to the parcel.
  const pickup = await pickupPoint(order, 'agent');
  const qLat = toCoord(req.query.lat);
  const qLng = toCoord(req.query.lng);
  const origin =
    qLat !== null && qLng !== null && !(order.route === 'hub' && ['In Transit', 'At Hub'].includes(order.status))
      ? { lat: qLat, lng: qLng }
      : pickup.pin;
  const radiusM = platform.dispatch.agentRadiusKm * 1000;

  // collection leg → farmer-side fulfilment village (VCO assigns pickup agent).
  // delivery leg → consumer-side delivery village (Hub Incharge assigns last-mile
  // agent); falls back to the fulfilment village if none was captured.
  const leg = req.query.leg === 'delivery' ? 'delivery' : 'collection';
  const da = order.delivery_address || {};
  const village =
    leg === 'delivery'
      ? order.delivery_village || order.village || da.village_town || null
      : order.village || null;
  const taluk = (da.taluk || '').trim() || null;

  // The district the agent works in: the customer's once the parcel is hub-bound (it can
  // differ from the seller's), else the seller's. Same rule as POST /assign.
  let poolDistrict;
  try {
    poolDistrict = await agentDistrictFor(supabase, order);
  } catch (e) {
    console.error(`Order ${order.id}: agent district lookup failed:`, e.message);
    return res.status(500).json({ error: 'Could not check the delivery area. Please try again.' });
  }

  // The candidate pool in that district — the manual-fallback list.
  // Collection legs are worked by Delivery Agents. Last-mile (delivery) legs add
  // VCOs flagged can_deliver, so a VCO can take a nearby doorstep drop; they're
  // narrowed to their own coverage further down (a VCO is never a district-wide
  // fallback, only offered where their service_areas reach — "nearby only").
  let poolQuery = supabase
    .from('users')
    .select(
      'id, fname, lname, phone, agent_vehicle, village_town, service_villages, ' +
        'service_areas, hub_id, taluk, agent_lat, agent_lng, agent_loc_at, district, ' +
        'admin_role, can_deliver',
    )
    .eq('role', 'admin')
    .is('deleted_at', null)          // removed agents are not offered for assignment
    .eq('district', poolDistrict)
    .eq('status', 'active');
  poolQuery =
    leg === 'delivery'
      ? poolQuery.or('admin_role.eq.Delivery Agent,and(admin_role.eq.VCO,can_deliver.eq.true)')
      : poolQuery.eq('admin_role', 'Delivery Agent');
  const { data: all, error: ae } = await poolQuery;
  if (ae) return res.status(500).json({ error: ae.message });

  let onDuty;
  try {
    onDuty = await onDutyIds(supabase, (all || []).map((a) => a.id));
  } catch (e) {
    console.error(`Order ${order.id}: duty lookup failed:`, e.message);
    return res.status(500).json({ error: 'Could not check who is on duty. Please try again.' });
  }
  const vlc = (village || '').toLowerCase();
  const tlc = (taluk || '').toLowerCase();
  const oLat = origin ? origin.lat : null;
  const oLng = origin ? origin.lng : null;

  // Coverage from users.service_areas ([{taluk, villages[]}]); the legacy flat
  // service_villages[] still counts as a village match so nothing regresses.
  const covers = (a) => {
    const areas = Array.isArray(a.service_areas) ? a.service_areas : [];
    let cv = false;
    let ct = false;
    for (const ar of areas) {
      if (tlc && String(ar.taluk || '').toLowerCase() === tlc) ct = true;
      if (
        vlc &&
        Array.isArray(ar.villages) &&
        ar.villages.some((v) => String(v).toLowerCase() === vlc)
      ) {
        cv = true;
      }
    }
    if (
      !cv &&
      vlc &&
      Array.isArray(a.service_villages) &&
      a.service_villages.some((v) => String(v).toLowerCase() === vlc)
    ) {
      cv = true;
    }
    return { cv, ct };
  };

  // The hub this leg is worked out of: the PICKUP hub on a collection leg (the
  // seller's hub — a direct-delivery agent is picked from here), the DELIVERY hub on
  // a last-mile leg (the hub the parcel transited to). An agent "belongs to the same
  // hub" when their home hub matches it. Null on either side ⇒ no same-hub bonus,
  // never a crash.
  const legHubId = leg === 'delivery' ? order.delivery_hub_id : order.pickup_hub_id;

  const shape = (a) => {
    const { cv, ct } = covers(a);
    const at = recentPosition(a);
    const distance_m =
      oLat != null && oLng != null && at ? distanceMeters(Number(oLat), Number(oLng), at.lat, at.lng) : null;
    return {
      id: a.id,
      name: a.fname + (a.lname ? ' ' + a.lname : ''),
      phone: a.phone,
      vehicle: a.agent_vehicle || '',
      service_villages: a.service_villages || [],
      hub_id: a.hub_id || null,
      same_hub: !!(legHubId && a.hub_id && a.hub_id === legHubId),
      ready_today: onDuty.has(a.id),
      covers_village: cv,
      covers_taluk: ct,
      distance_m,
      // Within the pickup radius — the picker's default list. Unknown distance is
      // never "within": it is offered under "show all".
      within_radius: distance_m != null && distance_m <= radiusM,
    };
  };

  // Same hub first (a direct pickup should go to an agent of the seller's own hub),
  // then ready-first, then within the pickup radius, then better coverage (village > taluk > none), then nearest,
  // then name — the order the picker defaults to and displays in.
  const rankKey = (s) => [
    s.same_hub ? 0 : 1,
    s.ready_today ? 0 : 1,
    s.within_radius ? 0 : 1,
    s.covers_village ? 0 : s.covers_taluk ? 1 : 2,
    s.distance_m ?? Infinity,
  ];
  const bySort = (x, y) => {
    const kx = rankKey(x);
    const ky = rankKey(y);
    for (let i = 0; i < kx.length; i++) if (kx[i] !== ky[i]) return kx[i] - ky[i];
    return x.name.localeCompare(y.name);
  };

  // Compose the pool explicitly rather than leaning on the DB .or() alone: a
  // Delivery Agent stays in the district-wide fallback (coverage or not); on a
  // delivery leg a can_deliver VCO is added but ONLY where their service_areas
  // actually reach (nearby only). Anyone else is out.
  const pool = (all || []).filter((a) => {
    if (a.admin_role === 'Delivery Agent') return true;
    if (leg === 'delivery' && a.admin_role === 'VCO' && a.can_deliver === true) {
      const { cv, ct } = covers(a);
      return cv || ct;
    }
    return false;
  });

  const shaped = pool.map(shape);
  const matched = shaped.filter((s) => s.covers_village || s.covers_taluk).sort(bySort);
  const allSorted = [...shaped].sort(bySort);

  res.json({
    leg,
    village: village || null,
    taluk: taluk || null,
    origin: origin ? 'pickup' : null,
    radius_km: platform.dispatch.agentRadiusKm,
    matched,
    all: allSorted,
  });
});

// ── GET /orders/:id/delivery-hubs  (VCO/admin — destination hub for a hub order) ─
// When the VCO routes an order VIA HUB, the parcel needs a destination hub to take
// the line-haul to. This returns the candidate hubs for the CONSUMER's delivery
// area (every active taluk hub in the delivery district) with a deterministic
// suggestion (the hub in the consumer's own taluk, else nearest) — the VCO confirms
// or overrides it in a dropdown. Same guard as eligible-agents: the VCO picks the
// route at verify, senior admins via the assign permission.
router.get('/:id/delivery-hubs', async (req, res) => {
  if (req.user.admin_role !== 'VCO' && !can(req.user, 'delivery_assignment', 'assign')) {
    return res.status(403).json({ error: 'Delivery assignment permission required.' });
  }

  const { data: order, error: oe } = await supabase
    .from('orders')
    .select('id, district, delivery_address, delivery_hub_id, delivered_lat, delivered_lng')
    .eq('id', req.params.id)
    .single();
  if (oe || !order) return res.status(404).json({ error: 'Order not found.' });

  const { suggested_hub_id, hubs } = await suggestDeliveryHubs(supabase, deliveryPlace(order));

  // Keep whatever the order already carries as the current pick (stamped at
  // placement from the consumer taluk); the suggestion is the default when unset.
  // One switched off since then is no longer a pick.
  let current = order.delivery_hub_id || null;
  if (current && !hubs.some((h) => h.id === current)) {
    const { data: cur, error: curErr } = await supabase
      .from('hubs').select('is_active').eq('id', current).maybeSingle();
    if (curErr) console.error(`Order ${order.id}: current hub lookup failed:`, curErr.message);
    else if (cur && cur.is_active === false) current = null;
  }
  res.json({ current_hub_id: current, suggested_hub_id, hubs });
});

// Pickup-origin fallback for the map: the tracking line should start where the
// parcel was picked up — the FARMER's location on the direct lane, the HUB on the
// hub lane. Neither farms nor hubs reliably carry a stored pin, so (exactly like the
// destination) we geocode the address once and write it back — onto the order's
// dispatched_lat/lng AND onto the source record (users.farm_lat/lng or hubs.lat/lng)
// so every future order through it reuses the coordinate. Only ever fills a null pin,
// so a real GPS-stamped dispatch (the At-Hub pickup scan) is never overwritten.
// Best-effort: no key, no address, or a failed geocode just leaves the origin null and
// the map starts the line from the live agent instead. Mutates `order` in place.
async function backfillDispatchOrigin(order, route) {
  if (order.dispatched_lat != null || order.dispatched_lng != null) return;
  if (!geocodingEnabled()) return;

  if (route === 'hub') {
    // The hub the last-mile agent dispatched from. Prefer the assigned agent's hub;
    // fall back to the delivery district's main hub.
    let hub = null;
    const HUB_COLS = 'id, name, taluk, district, state, lat, lng';
    if (order.agent_id) {
      const { data: agent, error: aErr } = await supabase
        .from('users').select('hub_id').eq('id', order.agent_id).maybeSingle();
      if (aErr) console.error('Order tracking agent-hub lookup failed:', aErr.message);
      if (agent && agent.hub_id) {
        const { data: h, error: hErr } = await supabase
          .from('hubs').select(HUB_COLS).eq('id', agent.hub_id).maybeSingle();
        if (hErr) console.error('Order tracking hub lookup failed:', hErr.message);
        hub = h || null;
      }
    }
    if (!hub && order.district) {
      const { data: h, error: hErr } = await supabase
        .from('hubs').select(HUB_COLS)
        .eq('district', order.district).eq('hub_type', 'main').maybeSingle();
      if (hErr) console.error('Order tracking main-hub lookup failed:', hErr.message);
      hub = h || null;
    }
    if (!hub) return;

    let lat = hub.lat, lng = hub.lng;
    if (lat == null || lng == null) {
      const geo = await geocodeAddress({
        city: hub.taluk || hub.name, taluk: hub.taluk,
        district: hub.district, state: hub.state || 'Tamil Nadu',
      });
      if (!geo) return;
      lat = geo.lat; lng = geo.lng;
      const { error: upErr } = await supabase
        .from('hubs').update({ lat, lng }).eq('id', hub.id);
      if (upErr) console.error('Order tracking hub-origin write-back failed:', upErr.message);
    }
    order.dispatched_lat = lat; order.dispatched_lng = lng;
  } else {
    // Direct lane: the farmer's location. A single-seller order leaves seller_id null,
    // so read the farmer off the items (the first item that names one).
    let farmerId = order.seller_id || null;
    if (!farmerId) {
      const { data: items, error: iErr } = await supabase
        .from('order_items').select('farmer_id').eq('order_id', order.id);
      if (iErr) console.error('Order tracking item-farmer lookup failed:', iErr.message);
      const withFarmer = (items || []).find((i) => i.farmer_id);
      farmerId = withFarmer ? withFarmer.farmer_id : null;
    }
    if (!farmerId) return;

    const { data: farmer, error: fErr } = await supabase
      .from('users')
      .select('farm_lat, farm_lng, house_no, street1, street2, landmark, village_town, city, taluk, district, pincode, state')
      .eq('id', farmerId).maybeSingle();
    if (fErr) console.error('Order tracking farmer lookup failed:', fErr.message);
    if (!farmer) return;

    let lat = farmer.farm_lat, lng = farmer.farm_lng;
    if (lat == null || lng == null) {
      const geo = await geocodeAddress(farmer);
      if (!geo) return;
      lat = geo.lat; lng = geo.lng;
      const { error: upErr } = await supabase
        .from('users').update({ farm_lat: lat, farm_lng: lng }).eq('id', farmerId);
      if (upErr) console.error('Order tracking farm-origin write-back failed:', upErr.message);
    }
    order.dispatched_lat = lat; order.dispatched_lng = lng;
  }

  const { error: oErr } = await supabase
    .from('orders')
    .update({ dispatched_lat: order.dispatched_lat, dispatched_lng: order.dispatched_lng })
    .eq('id', order.id);
  if (oErr) console.error('Order tracking dispatch-origin write-back failed:', oErr.message);
}

// ── GET /orders/:id/track  (consumer who owns it, or any staff) ───────────────
router.get('/:id/track', async (req, res) => {
  const u = req.user;
  const isCode = req.params.id.startsWith('ORD');
  let q = supabase.from('orders').select('*');
  q = isCode ? q.eq('code', req.params.id) : q.eq('id', req.params.id);
  const { data: order, error } = await q.single();

  if (error || !order) return res.status(404).json({ error: 'Order not found.' });

  if (u.role === 'consumer' && order.consumer_id !== u.id) {
    return res.status(403).json({ error: 'You can only track your own orders.' });
  }
  if (u.role !== 'consumer' && (await refuseOutOfScope(req, res, order))) return;

  const { data: history, error: historyErr } = await supabase
    .from('order_history')
    .select('label, note, ts')
    .eq('order_id', order.id)
    .order('ts', { ascending: true });

  if (historyErr) {
    console.error('Order tracking history lookup failed:', historyErr.message);
    return res.status(500).json({ error: 'Could not load tracking for this order. Please try again.' });
  }

  // Destination fallback for the map: an order that was never map-pinned at checkout
  // has no dest_lat/lng. The first time it's tracked, geocode its delivery address —
  // the captured delivery_address, or the consumer's registered address — and persist
  // the result, so the (billable) geocode is paid once and only for orders someone
  // actually opens the map on. Best-effort: no key, no address, or a failed geocode
  // just leaves it null and the map falls back to the pipeline stepper.
  if (order.dest_lat == null && order.dest_lng == null && geocodingEnabled()) {
    let addr =
      order.delivery_address && typeof order.delivery_address === 'object'
        ? order.delivery_address
        : null;
    if (!addr && order.consumer_id) {
      const { data: consumer, error: cErr } = await supabase
        .from('users')
        .select('house_no, street1, street2, landmark, village_town, city, taluk, district, pincode, state')
        .eq('id', order.consumer_id)
        .maybeSingle();
      if (cErr) console.error('Order tracking consumer-address lookup failed:', cErr.message);
      addr = consumer || null;
    }
    const geo = addr ? await geocodeAddress(addr) : null;
    if (geo) {
      order.dest_lat = geo.lat;
      order.dest_lng = geo.lng;
      const { error: upErr } = await supabase
        .from('orders')
        .update({ dest_lat: geo.lat, dest_lng: geo.lng })
        .eq('id', order.id);
      if (upErr) console.error('Order tracking geocode write-back failed:', upErr.message);
    }
  }

  const route  = resolveRoute(order);
  // Defensive: an unrecognised route must not throw here. This handler is async, and
  // an async throw in Express 4 is not caught — the response never goes out and the
  // caller hangs rather than getting an error.
  const stages = STAGE_MAP[route] || STAGE_MAP.direct;

  // Fill the pickup origin (farmer on the direct lane, hub on the hub lane) the first
  // time this order is tracked, so the map's route line starts where the parcel was
  // collected rather than at the moving agent. Best-effort — see the helper.
  await backfillDispatchOrigin(order, route);

  // Build the route map — each node shows whether it's done, active, or pending
  const routeMap = stages.map((label, i) => ({
    step:   i,
    label,
    status: i < order.stage ? 'done' : i === order.stage ? 'active' : 'pending',
  }));

  // Live position of the assigned agent, for the tracking map's moving dot. The
  // agent's device sends its location (POST /auth/location, or PATCH /auth/me from the
  // browser) while out delivering. Shown only while this parcel is on the road and the
  // position is recent, so nobody sees where an agent goes after the job (AGT-08).
  // Best-effort: no assigned agent, or an agent who never shared location, → null.
  // A failed read must not sink tracking — the map simply shows no live dot.
  let agentLoc = null;
  if (order.agent_id && ON_ROAD.includes(order.status)) {
    const { data: ag, error: agErr } = await supabase
      .from('users')
      .select('agent_lat, agent_lng, agent_loc_at')
      .eq('id', order.agent_id)
      .maybeSingle();
    if (agErr) {
      console.error('Order tracking agent-location lookup failed:', agErr.message);
    } else {
      const at = recentPosition(ag, platform.dispatch.trackMaxAgeMin);
      if (at) agentLoc = { ...at, at: ag.agent_loc_at };
    }
  }

  res.json({
    order: {
      id:       order.id,
      code:     order.code,
      status:   order.status,
      stage:    order.stage,
      route,
      cancelled: order.cancelled,
      // Map endpoints for the tracking route line, all best-effort/nullable (a pin
      // or a device fix can be declined). dest = where the parcel is headed,
      // dispatched = where the hub sent it, delivered = where it actually arrived.
      dest_lat:        order.dest_lat ?? null,
      dest_lng:        order.dest_lng ?? null,
      dispatched_lat:  order.dispatched_lat ?? null,
      dispatched_lng:  order.dispatched_lng ?? null,
      delivered_lat:   order.delivered_lat ?? null,
      delivered_lng:   order.delivered_lng ?? null,
    },
    agent: order.agent_name ? {
      name:    order.agent_name,
      phone:   order.agent_phone,
      vehicle: order.agent_vehicle,
    } : null,
    // The agent's last-known live coordinates + when they were captured, or null.
    agentLoc,
    eta:      order.eta_ts,
    routeMap,
    timeline: history,
  });
});

module.exports = router;
