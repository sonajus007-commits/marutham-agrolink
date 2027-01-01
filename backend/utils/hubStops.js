// The hubs a parcel passes through on its way to the last one (HUB-08, migration 077).
//
// It is 'In Transit' the whole way; the stop columns say where it is. Arrival at the
// LAST hub is not a stop: that is the scan that makes it 'At Hub'.

const { COMPANY_WIDE_ROLES, REGION_ROLES, managedHubIds, deliveryDistrict } = require('./scope');

const IN_TRANSIT = 'In Transit';

/** The hub that has the parcel now, between collection and its last hub; else null. */
const heldAt = (o) => (o.status === IN_TRANSIT && o.stop_hub_id && !o.stop_left_at ? o.stop_hub_id : null);

/** The seller's own hub, when the parcel has to go on from there to another. */
const firstHub = (o) =>
  (o.delivery_hub_id && o.pickup_hub_id && o.pickup_hub_id !== o.delivery_hub_id ? o.pickup_hub_id : null);

/** Where whoever collects it in the village should take it. `closed` = hubs switched off. */
const dropHubId = (o, closed = new Set()) => {
  const first = firstHub(o);
  return first && !closed.has(first) ? first : o.delivery_hub_id || null;
};

/** Hubs that may take the parcel in now: where it was sent, and always its last hub, which
 *  must never have to refuse a parcel standing at its door. Empty while a hub has it. */
function receivingHubs(o) {
  if (o.status !== IN_TRANSIT || !o.delivery_hub_id) return [];
  if (heldAt(o)) return [o.delivery_hub_id];
  return [...new Set([o.stop_hub_id ? o.next_hub_id : firstHub(o), o.delivery_hub_id].filter(Boolean))];
}

/** null = may act for any hub on an order they can reach: managers, and hub staff with no
 *  hub on record, whose district stands in for it (as in scope.hubMayReceive). */
async function actingHubs(db, user) {
  if (COMPANY_WIDE_ROLES.has(user.admin_role) || REGION_ROLES.has(user.admin_role)
    || user.admin_role === 'District Manager') return null;
  const hubs = await managedHubIds(db, user);
  return hubs.length ? hubs : null;
}

/**
 * Add `hub_leg` to each In Transit parcel, for the hub queue of this user:
 *   at       the hub holding it, or null while it is on the road
 *   to       where it was last sent, when on the road
 *   last     its last hub
 *   receive  hubs this user may take it in at (the last hub is the normal check-in)
 *   can_send this user may send it on
 * Throws when it cannot be read.
 */
async function attachHubLegs(db, user, orders) {
  const live = orders.filter((o) => o.status === IN_TRANSIT && o.delivery_hub_id);
  if (!live.length) return orders;
  const mine = await actingHubs(db, user);
  const ids = [...new Set(live.flatMap((o) => [o.pickup_hub_id, o.delivery_hub_id, o.stop_hub_id, o.next_hub_id]).filter(Boolean))];
  const { data, error } = await db.from('hubs').select('id, name, is_active').in('id', ids);
  if (error) throw new Error(`Hub names: ${error.message}`);
  const byId = new Map((data || []).map((h) => [h.id, h]));
  const hub = (id) => (id ? { id, name: byId.get(id)?.name || null } : null);
  for (const o of live) {
    const at = heldAt(o);
    o.hub_leg = {
      at: hub(at),
      to: at ? null : hub(o.stop_hub_id ? o.next_hub_id : null),
      last: hub(o.delivery_hub_id),
      receive: receivingHubs(o)
        .filter((id) => (!mine || mine.includes(id)) && (id === o.delivery_hub_id || byId.get(id)?.is_active !== false))
        .map(hub),
      can_send: !!at && (!mine || mine.includes(at)),
    };
  }
  return orders;
}

/** Where a parcel held at a hub can be sent: its last hub first, then the main hubs of the
 *  two districts it joins. Throws when it cannot be read. */
async function nextHubs(db, order) {
  const { data: last, error } = await db
    .from('hubs').select('id, name, district, hub_type, is_active').eq('id', order.delivery_hub_id).maybeSingle();
  if (error) throw new Error(`Last hub: ${error.message}`);
  const districts = [...new Set([order.district, last && last.district, deliveryDistrict(order)].filter(Boolean))];
  const mains = districts.length
    ? await db.from('hubs').select('id, name, district, hub_type, is_active')
      .in('district', districts).eq('hub_type', 'main').eq('is_active', true).order('name')
    : { data: [] };
  if (mains.error) throw new Error(`Main hubs: ${mains.error.message}`);
  const seen = new Set([order.stop_hub_id]);
  return [last, ...(mains.data || [])]
    .filter((h) => h && h.is_active !== false && !seen.has(h.id) && seen.add(h.id))
    .map(({ id, name, district, hub_type }) => ({ id, name, district, hub_type }));
}

/** Pin an update to the stop state that was read, so two people cannot both act on it. */
function pinStop(query, order) {
  let q = query.eq('id', order.id).eq('status', IN_TRANSIT);
  q = order.stop_hub_id ? q.eq('stop_hub_id', order.stop_hub_id) : q.is('stop_hub_id', null);
  return order.stop_left_at ? q.eq('stop_left_at', order.stop_left_at) : q.is('stop_left_at', null);
}

module.exports = { heldAt, firstHub, dropHubId, receivingHubs, actingHubs, attachHubLegs, nextHubs, pinStop };
