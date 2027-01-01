// ── Produce the VCO refuses at collection (VCO-03) ──────────────────────────
//
// Refusing SOME lines takes them off the order exactly as a seller's item decline does
// (utils/declineOrder): the customer is not charged and the rest travels. Refusing EVERY
// line cancels the parcel. Either way the goods are not put back on sale — they are
// spoiled, wrong, or were never there.

const supabase = require('../db/supabase');
const { cancelOrders } = require('./cancelOrder');
const { moveLinesOut, refundDeclinedLines } = require('./declineOrder');
const { lineSums, moneyAfterDecline } = require('./partialDecline');
const { notify, notifyMany } = require('./notifications');

// Codes match COLLECTION_REJECT_REASONS in packages/api-client.
const REJECT_REASONS = {
  spoiled: 'Spoiled or damaged',
  poor_quality: 'Poor quality',
  wrong_item: 'Wrong item',
  not_available: 'Seller does not have it',
};

// Why a visit came back with nothing. Codes match COLLECTION_FAILURE_REASONS.
const NOT_READY_REASONS = {
  seller_absent: 'Seller not there',
  not_packed: 'Parcel not packed yet',
  other: 'Other',
};

const has = (map, code) => typeof code === 'string' && Object.prototype.hasOwnProperty.call(map, code);

// The prefix is read back by packages/lib (isCollectionReject): keep the two in step.
const rejectText = (code) => `Rejected at collection: ${REJECT_REASONS[code]}`;

const listed = (lines, codeOf) => lines.map((l) => `${l.name} (${REJECT_REASONS[codeOf(l)]})`).join(', ');
const sellerIdsOf = (order, lines) =>
  [...new Set([order.seller_id, ...lines.map((l) => l.farmer_id)].filter(Boolean))];

/** Cancel a parcel whose every line was refused. Returns { conflict } if it moved first. */
async function rejectWholeParcel(order, lines, codeOf, actor) {
  const sellers = sellerIdsOf(order, lines);
  const codes = [...new Set(lines.map(codeOf))];
  const { cancelled, refunds } = await cancelOrders([order], {
    reason: codes.length === 1 ? `${rejectText(codes[0])}.` : `Rejected at collection: ${listed(lines, codeOf)}.`,
    sellerFault: true,
    restock: false,
    sellerId: sellers[0],
    ifStatus: order.status,
  });
  if (!cancelled.length) return { conflict: true };

  const data = { order_id: order.id, code: order.code || null };
  await notifyMany(sellers, {
    type: 'collection_rejected',
    title: 'Parcel not accepted at collection',
    body: `${actor.fname} could not accept order ${order.code}: ${listed(lines, codeOf)}. The order is cancelled.`,
    data,
  });
  if (order.consumer_id) {
    await notify(order.consumer_id, {
      type: 'order_cancelled',
      title: 'Your order could not be supplied',
      body: `The produce in ${order.code} did not pass our check at collection, so it was cancelled. ` +
        (refunds.length ? 'Your payment is being refunded.' : 'You will not be charged for it.'),
      data: { ...data, order_id: order.parent_order_id || order.id },
    });
  }
  return { refund: refunds[0] || null };
}

/** Take the refused lines off the order, before it advances. Returns { error } (nothing
 *  written), or what the advance and settleRejectedLines need. */
async function takeOffRejected(order, lines, codeOf) {
  let parentBefore = null;
  if (order.parent_order_id) {
    const { data, error } = await supabase
      .from('orders')
      .select('total, pay_status, pay_method, refund_amt')
      .eq('id', order.parent_order_id)
      .maybeSingle();
    if (error) return { error: error.message };
    parentBefore = data;
  }
  const sums = lineSums(lines);
  const moved = await moveLinesOut(order, lines, (l) => rejectText(codeOf(l)));
  if (moved.error) return { error: moved.error };
  return { updates: moneyAfterDecline(order, sums), parentBefore, lineTotal: sums.line };
}

/** After the advance has committed: refund, timeline, and tell both sides. Best effort. */
async function settleRejectedLines(order, lines, codeOf, taken, actor) {
  const { error } = await supabase.from('order_history').insert({
    order_id: order.id,
    label: 'Items rejected at collection',
    note: `VCO ${actor.fname} did not accept: ${listed(lines, codeOf)}.`,
  });
  if (error) console.error(`Order ${order.id}: rejected-items history failed:`, error.message);

  const refund = await refundDeclinedLines(order, taken.parentBefore, taken.lineTotal);
  const data = { order_id: order.id, code: order.code || null };
  await notifyMany(sellerIdsOf(order, lines), {
    type: 'collection_rejected',
    title: 'Items not accepted at collection',
    body: `${actor.fname} did not accept from order ${order.code}: ${listed(lines, codeOf)}. You will not be paid for these.`,
    data,
  });
  if (order.consumer_id) {
    await notify(order.consumer_id, {
      type: 'order_partially_accepted',
      title: 'Part of your order could not be supplied',
      body: `Not supplied: ${lines.map((l) => l.name).join(', ')}. The rest of your order is on its way.` +
        (refund ? ' The amount for the missing items is being refunded.' : ' You will not be charged for them.'),
      data: { ...data, order_id: order.parent_order_id || order.id },
    });
  }
  return refund;
}

module.exports = {
  REJECT_REASONS, NOT_READY_REASONS, has, sellerIdsOf,
  rejectWholeParcel, takeOffRejected, settleRejectedLines,
};
