// Who a field worker must reach, and where, for each parcel on their list.
//
//   sellers  — for a VCO: whose goods these are, and the farm or shop to collect from.
//   pickup   — for the person carrying a leg: who holds the parcel now (the VCO in the
//              village, or the hub) and where that is.
//   drop_hub — for the agent carrying VCO → hub: the hub to hand it to.
//
// PRIVACY: each person gets only the contact their own step needs. An agent collects from
// the VCO, so they are never sent the seller's phone. Only live parcels carry contacts:
// once delivered or cancelled there is nobody to call.
//
// BEST-EFFORT: a failed lookup returns contacts: null, which the app shows as "could not
// load". It must never hide the parcel or block the work.

const { inChunks } = require('./paging');
const { toCoord } = require('./geo');
const { dropHubId } = require('./hubStops');

const SELLER_STATUSES = new Set(['Order Received', 'Order Accepted', 'Packed', 'VCO Verified']);
const LIVE_STATUSES = new Set([...SELLER_STATUSES, 'In Transit', 'At Hub']);

const PERSON = 'id, fname, lname, business_name, phone, country_code, admin_role';
const ADDRESS = 'house_no, street1, street2, landmark, village_town, taluk, district, state, pincode';

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const uniq = (list) => [...new Set(list.filter(Boolean))];
const fullName = (u) => [u.fname, u.lname].filter(Boolean).join(' ') || null;
const phoneOf = (u) => (u && u.phone ? `${u.country_code || '+91'} ${u.phone}` : null);

const addressOf = (r) => ({
  house_no: r.house_no, street1: r.street1, street2: r.street2, landmark: r.landmark,
  village_town: r.village_town, taluk: r.taluk, district: r.district, state: r.state, pincode: r.pincode,
});
const pin = (lat, lng) => {
  const la = toCoord(lat);
  const ln = toCoord(lng);
  return la === null || ln === null ? { lat: null, lng: null } : { lat: la, lng: ln };
};

/** Rows of one inChunks read, or a throw that the caller turns into contacts: null. */
async function rows(what, ids, build) {
  if (!ids.length) return [];
  const { data, error } = await inChunks(ids, build);
  if (error) throw new Error(`${what} lookup failed: ${error.message}`);
  return data;
}

/** What `user` needs on `order`, before anything is looked up. */
function needsOf(user, order) {
  const none = { sellers: false, pickup: null, dropHub: false };
  if (!order || order.cancelled || !LIVE_STATUSES.has(order.status)) return none;
  const isAgent = user.admin_role === 'Delivery Agent';
  const isVCO = user.admin_role === 'VCO';
  if (!isAgent && !isVCO) return none;

  const hub = order.route === 'hub';
  const onAgentLeg = order.agent_id === user.id;
  const onCollection = order.collection_agent_id === user.id;
  let pickup = null;
  if (order.status === 'VCO Verified') {
    // The open pool too: an agent deciding whether to take it needs to know where it is.
    const named = hub ? order.collection_agent_id : order.agent_id;
    if (hub ? onCollection : onAgentLeg) pickup = 'vco';
    else if (isAgent && !named) pickup = 'vco';
  } else if (hub && ['In Transit', 'At Hub'].includes(order.status) && (onAgentLeg || (isAgent && !order.agent_id && !onCollection))) {
    pickup = 'hub';
  }
  return {
    sellers: isVCO && SELLER_STATUSES.has(order.status),
    pickup,
    dropHub: hub && onCollection && !order.stop_hub_id && ['VCO Verified', 'In Transit'].includes(order.status),
  };
}

/**
 * Attach `contacts` to every order that needs one. Mutates and returns `orders`.
 * @param {object} db    supabase client
 * @param {object} user  the signed-in VCO or Delivery Agent
 */
async function attachFieldContacts(db, user, orders) {
  const wanted = orders
    .map((order) => ({ order, need: needsOf(user, order) }))
    .filter(({ need }) => need.sellers || need.pickup || need.dropHub);
  if (!wanted.length) return orders;

  try {
    const forSellers = wanted.filter((w) => w.need.sellers).map((w) => w.order);
    const forVco = wanted.filter((w) => w.need.pickup === 'vco').map((w) => w.order);
    const forHub = wanted.filter((w) => w.need.pickup === 'hub' || w.need.dropHub).map((w) => w.order);
    const assignerOf = (o) => (o.route === 'hub' ? o.collection_assigned_by : o.agent_assigned_by);

    const activeVcos = () => db.from('users').select(`${PERSON}, village_town, district, hub_id`)
      .eq('role', 'admin').eq('admin_role', 'VCO').eq('status', 'active').is('deleted_at', null);

    const [lines, hubs, villageVcos, hubVcos] = await Promise.all([
      rows('Order seller', forSellers.map((o) => o.id), (ids) =>
        db.from('order_items').select('id, order_id, farmer_id').in('order_id', ids).order('id')),
      rows('Hub', uniq(forHub.flatMap((o) => [o.delivery_hub_id, o.pickup_hub_id])), (ids) =>
        db.from('hubs').select(`id, name, lat, lng, hub_incharge_id, is_active, ${ADDRESS}`).in('id', ids).order('id')),
      rows('Village VCO', uniq(forVco.map((o) => o.village)), (villages) =>
        activeVcos().in('village_town', villages).order('id')),
      rows('Hub VCO', uniq(forVco.map((o) => o.pickup_hub_id)), (ids) =>
        activeVcos().in('hub_id', ids).order('id')),
    ]);

    const sellerIds = new Map(forSellers.map((o) => [
      o.id, uniq([o.seller_id, ...lines.filter((l) => l.order_id === o.id).map((l) => l.farmer_id)]),
    ]));
    const people = await rows(
      'Contact',
      uniq([...[...sellerIds.values()].flat(), ...forVco.map(assignerOf), ...hubs.map((h) => h.hub_incharge_id)]),
      (ids) => db.from('users').select(`${PERSON}, farm_lat, farm_lng, ${ADDRESS}`).in('id', ids).order('id'),
    );
    const person = new Map(people.map((p) => [p.id, p]));
    const hubById = new Map(hubs.map((h) => [h.id, h]));

    const sellerContact = (id) => {
      const s = person.get(id);
      return s && {
        kind: 'seller', name: s.business_name || fullName(s), phone: phoneOf(s),
        address: addressOf(s), ...pin(s.farm_lat, s.farm_lng),
      };
    };
    const closed = new Set(hubs.filter((h) => h.is_active === false).map((h) => h.id));
    const hubContact = (order, id = order.delivery_hub_id) => {
      const h = hubById.get(id);
      return h ? {
        kind: 'hub', name: h.name, phone: phoneOf(person.get(h.hub_incharge_id)),
        address: addressOf(h), ...pin(h.lat, h.lng),
      } : null;
    };
    // The order does not record who verified it. Whoever named the agent is that VCO in the
    // normal flow. Otherwise it is the VCO of the village, else of the seller's hub (the
    // same two rules that put the parcel on a VCO's list), when there is exactly one.
    const vcoContact = (order) => {
      const assigner = person.get(assignerOf(order));
      const inVillage = villageVcos.filter(
        (v) => norm(v.village_town) === norm(order.village) && norm(v.district) === norm(order.district));
      const local = inVillage.length
        ? inVillage
        : hubVcos.filter((v) => order.pickup_hub_id && v.hub_id === order.pickup_hub_id);
      const who = assigner && assigner.admin_role === 'VCO' ? assigner
        : local.length === 1 ? local[0] : assigner || null;
      // The person carrying it is not told to collect it from themselves.
      if (who && who.id === user.id) return null;
      return {
        kind: 'vco', name: who ? fullName(who) : null, phone: phoneOf(who),
        address: { village_town: order.village, district: order.district },
        ...pin(order.verified_lat, order.verified_lng),
      };
    };

    for (const { order, need } of wanted) {
      order.contacts = {
        ...(need.sellers ? { sellers: sellerIds.get(order.id).map(sellerContact).filter(Boolean) } : {}),
        ...(need.pickup ? { pickup: need.pickup === 'hub' ? hubContact(order) : vcoContact(order) } : {}),
        ...(need.dropHub ? { drop_hub: hubContact(order, dropHubId(order, closed)) } : {}),
      };
    }
  } catch (e) {
    console.error('attachFieldContacts failed:', e.message);
    for (const { order } of wanted) order.contacts = null;
  }
  return orders;
}

module.exports = { attachFieldContacts, needsOf };
