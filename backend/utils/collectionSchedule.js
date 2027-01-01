// A VCO's collection list for the day (VCO-09): one stop per seller, grouped by village,
// so the round can be planned before leaving. It holds every parcel still at a farm that is
// on this VCO's list: packed ones to collect, and accepted ones still being packed.

const { vcoQueueTerms } = require('./vcoArea');
const { attachFieldContacts } = require('./fieldContacts');
const { inChunks } = require('./paging');
const { SPLIT_ROUTE } = require('./orderSplit');

const LIMIT = 500;

/** Throws on a failed read: an empty list would tell the VCO there is nothing to collect. */
async function collectionSchedule(db, vco) {
  const terms = vcoQueueTerms(vco);
  if (!terms.length) return { ready: 0, coming: 0, stops: [] };

  const { data, error } = await db
    .from('orders')
    .select('id, code, status, stage, route, cancelled, village, district, seller_id, seller_name, created_at, collection_attempts, last_collection_failure, collection_visit_from, collection_visit_to')
    .in('status', ['Order Accepted', 'Packed'])
    .eq('cancelled', false)
    .or(terms.join(','))
    .order('created_at', { ascending: true })
    .limit(LIMIT);
  if (error) throw new Error(`Schedule orders: ${error.message}`);
  // The container of a split order is not a parcel; its parts are.
  const orders = (data || []).filter((o) => o.route !== SPLIT_ROUTE);
  if (!orders.length) return { ready: 0, coming: 0, stops: [] };

  const items = await inChunks(orders.map((o) => o.id), (ids) =>
    db.from('order_items').select('id, order_id, farmer_id').in('order_id', ids).order('id'));
  if (items.error) throw new Error(`Schedule items: ${items.error.message}`);

  const stops = new Map();
  for (const o of orders) {
    const lines = items.data.filter((i) => i.order_id === o.id);
    const seller = o.seller_id || (lines[0] && lines[0].farmer_id) || null;
    const key = seller || o.id;
    if (!stops.has(key)) {
      stops.set(key, { village: o.village || null, name: o.seller_name || null, items: 0, ready: 0, orders: [], first: o });
    }
    const stop = stops.get(key);
    stop.items += lines.length;
    if (o.status === 'Packed') stop.ready += 1;
    stop.orders.push({
      id: o.id, code: o.code, status: o.status, created_at: o.created_at,
      attempts: o.collection_attempts || 0, last_failure: o.last_collection_failure || null,
      collection_visit_from: o.collection_visit_from || null,
      collection_visit_to: o.collection_visit_to || null,
    });
  }

  const list = [...stops.values()];
  // Best-effort: a stop with no contact still shows its village and parcels.
  await attachFieldContacts(db, vco, list.map((s) => s.first));

  // Villages with something ready come first, oldest order first; then stops inside each.
  const oldest = (s) => String((s.orders.find((o) => o.status === 'Packed') || s.orders[0]).created_at || '');
  const rank = (a, b) => Number(!a.ready) - Number(!b.ready) || oldest(a).localeCompare(oldest(b));
  list.sort(rank);
  const villages = [...new Set(list.map((s) => s.village))];
  list.sort((a, b) => villages.indexOf(a.village) - villages.indexOf(b.village) || rank(a, b));

  const ready = list.reduce((n, s) => n + s.ready, 0);
  return {
    ready,
    coming: orders.length - ready,
    stops: list.map(({ first, name, ...s }) => {
      const contact = (first.contacts && first.contacts.sellers && first.contacts.sellers[0]) || null;
      return { ...s, name: (contact && contact.name) || name, contact };
    }),
  };
}

module.exports = { collectionSchedule };
