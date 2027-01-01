// The time window a VCO gives the sellers of a village for their collection (SEL-20).

const { vcoQueueTerms } = require('./vcoArea');
const { inChunks } = require('./paging');
const { SPLIT_ROUTE } = require('./orderSplit');

const IST_MS = 5.5 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MAX_ORDERS = 200;
const MAX_WINDOW_MS = 6 * HOUR;
const MAX_AHEAD_MS = 72 * HOUR;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Validate { order_ids, from, to }; both times null takes the promise back. */
function parseVisit(body, now = Date.now()) {
  const { order_ids: ids, from = null, to = null } = body || {};
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ORDERS || !ids.every((i) => typeof i === 'string' && UUID.test(i))) {
    return { error: `Choose between 1 and ${MAX_ORDERS} orders.` };
  }
  const orderIds = [...new Set(ids)];
  if (from === null && to === null) return { orderIds, from: null, to: null };
  const a = typeof from === 'string' ? Date.parse(from) : NaN;
  const b = typeof to === 'string' ? Date.parse(to) : NaN;
  if (Number.isNaN(a) || Number.isNaN(b) || b <= a || b - a > MAX_WINDOW_MS) {
    return { error: 'Choose a collection time of up to 6 hours.' };
  }
  if (b <= now) return { error: 'That time has already passed. Choose a later one.' };
  if (a > now + MAX_AHEAD_MS) return { error: 'Choose a time within the next 3 days.' };
  return { orderIds, from: new Date(a).toISOString(), to: new Date(b).toISOString() };
}

/** "today, 2 pm to 4 pm", in Indian time whatever the server's clock is set to. */
function visitText(from, to, now = Date.now()) {
  const ist = (v) => new Date(new Date(v).getTime() + IST_MS);
  const clock = (v) => {
    const d = ist(v);
    const m = d.getUTCMinutes();
    return `${d.getUTCHours() % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${d.getUTCHours() < 12 ? 'am' : 'pm'}`;
  };
  const dayNo = (v) => Math.floor((new Date(v).getTime() + IST_MS) / (24 * HOUR));
  const gap = dayNo(from) - dayNo(now);
  const day = gap === 0 ? 'today' : gap === 1 ? 'tomorrow'
    : ist(from).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${day}, ${clock(from)} to ${clock(to)}`;
}

const sameTime = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * Save the window on those of `orderIds` that are on this VCO's list and still at the farm.
 * Returns { saved, sellers: Map<sellerId, order[]> }; `sellers` holds only parcels whose
 * time really changed, so saving twice alerts once. Throws on a failed read or write.
 */
async function saveVisit(db, vco, { orderIds, from, to }) {
  const terms = vcoQueueTerms(vco);
  if (!terms.length) return { saved: 0, sellers: new Map() };

  const found = await inChunks(orderIds, (ids) =>
    db.from('orders')
      .select('id, code, route, collection_visit_from, collection_visit_to')
      .in('id', ids)
      .in('status', ['Order Accepted', 'Packed'])
      .eq('cancelled', false)
      .or(terms.join(','))
      .order('id'));
  if (found.error) throw new Error(`Visit orders: ${found.error.message}`);
  const mine = found.data.filter((o) => o.route !== SPLIT_ROUTE);
  const changed = mine.filter((o) => !sameTime(o.collection_visit_from, from) || !sameTime(o.collection_visit_to, to));
  if (!changed.length) return { saved: mine.length, sellers: new Map() };

  // Read before writing: once saved, a repeat tap sees no change and would alert nobody.
  const items = await inChunks(changed.map((o) => o.id), (ids) =>
    db.from('order_items').select('id, order_id, farmer_id').in('order_id', ids).order('id'));
  if (items.error) throw new Error(`Visit sellers: ${items.error.message}`);

  // The status is checked again in the write: a parcel may have been collected meanwhile.
  const { data: done, error } = await db
    .from('orders')
    .update({ collection_visit_from: from, collection_visit_to: to })
    .in('id', changed.map((o) => o.id))
    .in('status', ['Order Accepted', 'Packed'])
    .eq('cancelled', false)
    .select('id');
  if (error) throw new Error(`Visit update: ${error.message}`);
  const doneIds = new Set((done || []).map((o) => o.id));

  const sellers = new Map();
  for (const o of changed.filter((x) => doneIds.has(x.id))) {
    for (const s of new Set(items.data.filter((i) => i.order_id === o.id).map((i) => i.farmer_id).filter(Boolean))) {
      sellers.set(s, [...(sellers.get(s) || []), o]);
    }
  }
  return { saved: mine.length - changed.length + doneIds.size, sellers };
}

module.exports = { parseVisit, visitText, saveVisit };
