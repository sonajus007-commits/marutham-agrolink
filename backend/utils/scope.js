// ─────────────────────────────────────────────────────────────────────────────
// Row-level scope: WHICH orders and users a signed-in person may touch.
//
// requirePermission answers "may this role do this ACTION". It says nothing about
// WHICH row, so every route that took an :id let a role act on any row in the
// company. This module is the one place that decides the row question, so list
// routes and :id routes cannot disagree.
//
// The database client is passed in rather than required here: a module that closes
// over the client at load time needs a line in the test harness's purge list.
//
// Rule of thumb, shared with utils/agentCoverage: BLOCK ONLY ON POSITIVE EVIDENCE of
// a mismatch. A staffer or an old order with no district is not grounds for a refusal,
// or incomplete rows would strand real parcels. A row that names someone else, or a
// different district, is.
// ─────────────────────────────────────────────────────────────────────────────

// Head-office roles work the whole company.
const COMPANY_WIDE_ROLES = new Set([
  'Head Office', 'Board of Director', 'CEO', 'Managing Director', 'CFO', 'CTO',
  'Technical Admin', 'HR Admin', 'HR Manager', 'Finance Manager', 'Finance Executive',
  'Support Executive', 'Support Agent', 'Category Manager',
]);
const REGION_ROLES = new Set(['State Head', 'Zonal Manager', 'Regional Manager']);
const DISTRICT_ROLES = new Set(['District Manager', 'Hub Manager', 'Hub Incharge']);

// Who may force an order's status by hand (owner decision DEC-13). Deliberately NOT a
// permission-matrix action: the matrix cell it used to ride on also covers assigning
// agents, which is how a Hub Incharge came to hold it.
const STATUS_OVERRIDE_ROLES = new Set(['Head Office', 'District Manager']);

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const sameText = (a, b) => !!norm(a) && norm(a) === norm(b);

const homeDistrict = (user) => user.district_assign || user.district || null;

function canOverrideStatus(user) {
  return !!user && STATUS_OVERRIDE_ROLES.has(user.admin_role);
}

/** The district a parcel is going TO, when it differs from where it started. */
function deliveryDistrict(order) {
  const da = order && order.delivery_address;
  return (da && typeof da === 'object' && da.district) || null;
}

/** Does `order` start or end in `district`? Unknown on either side is not a mismatch. */
function orderTouchesDistrict(order, district) {
  if (!district || !order.district) return true;
  if (sameText(order.district, district)) return true;
  return sameText(deliveryDistrict(order), district);
}

/** Every district in the staffer's state, or null when they are not region-scoped. */
async function regionDistricts(db, user) {
  if (!REGION_ROLES.has(user.admin_role) || !user.state) return null;
  const { data, error } = await db.from('locations').select('district').eq('state', user.state);
  if (error) throw new Error(`Region lookup failed: ${error.message}`);
  return [...new Set((data || []).map((l) => l.district))];
}

// The Hubs page names a hub's staff on the hub row, which does not touch users.hub_id, so
// the two can disagree. Someone named on a hub runs it, whatever their own row says.
const HUB_STAFF_COLUMN = { 'Hub Manager': 'hub_manager_id', 'Hub Incharge': 'hub_incharge_id' };

/** The hubs a Hub Manager or Hub Incharge runs: named on the hub, plus their users.hub_id. */
async function managedHubIds(db, user) {
  const column = HUB_STAFF_COLUMN[user.admin_role];
  if (!column) return user.hub_id ? [user.hub_id] : [];
  const { data, error } = await db.from('hubs').select('id').eq(column, user.id);
  if (error) throw new Error(`Managed hub lookup failed: ${error.message}`);
  return [...new Set([...(data || []).map((h) => h.id), ...(user.hub_id ? [user.hub_id] : [])])];
}

/**
 * The active Hub Incharges to alert about a hub: named on the hub, or carrying it on their
 * account (the same two sources as managedHubIds). Alerts are best-effort, so a failed read
 * is logged and the other source still answers.
 */
async function hubInchargeIds(db, hubId) {
  if (!hubId) return [];
  const active = () => db
    .from('users').select('id')
    .eq('role', 'admin').eq('admin_role', 'Hub Incharge').eq('status', 'active').is('deleted_at', null);
  const [hub, byAccount] = await Promise.all([
    db.from('hubs').select('hub_incharge_id').eq('id', hubId).maybeSingle(),
    active().eq('hub_id', hubId),
  ]);
  if (hub.error) console.error('hubInchargeIds hub lookup failed:', hub.error.message);
  if (byAccount.error) console.error('hubInchargeIds staff lookup failed:', byAccount.error.message);
  const ids = new Set((byAccount.data || []).map((u) => u.id));
  const named = hub.data && hub.data.hub_incharge_id;
  if (named && !ids.has(named)) {
    // The hub row can still name someone who has since left or changed role.
    const { data, error } = await active().eq('id', named);
    if (error) console.error('hubInchargeIds named lookup failed:', error.message);
    (data || []).forEach((u) => ids.add(u.id));
  }
  return [...ids];
}

/** Does this order start, end, stop at, or head for one of `hubs`? */
function orderAtHubs(order, hubs) {
  return [order.pickup_hub_id, order.delivery_hub_id, order.stop_hub_id, order.next_hub_id].some((h) => hubs.includes(h));
}

/** Does this seller have goods in this order? A split child names them directly. */
async function sellerOwnsOrder(db, user, order) {
  if (order.seller_id) return order.seller_id === user.id;
  const { data, error } = await db
    .from('order_items').select('id').eq('order_id', order.id).eq('farmer_id', user.id).limit(1);
  if (error) throw new Error(`Seller item lookup failed: ${error.message}`);
  return !!(data && data.length);
}

/**
 * May this user see or act on this order at all? Throws on a failed lookup: a scope
 * check that cannot be answered must fail, and the caller answers 500.
 */
async function orderInScope(db, user, order) {
  if (!user || !order) return false;
  if (user.role === 'consumer') return order.consumer_id === user.id;
  if (user.role === 'farmer') return sellerOwnsOrder(db, user, order);
  if (user.role !== 'admin') return false;

  const role = user.admin_role;
  if (COMPANY_WIDE_ROLES.has(role)) return true;

  if (role === 'Delivery Agent') {
    if (order.agent_id === user.id || order.collection_agent_id === user.id) return true;
    // Named for someone else: not theirs. Unnamed: the open pool in their district.
    if (order.agent_id || order.collection_agent_id) return false;
    return orderTouchesDistrict(order, user.district);
  }

  if (role === 'VCO') {
    if (order.agent_id === user.id || order.collection_agent_id === user.id) return true;
    if (user.hub_id && order.pickup_hub_id === user.hub_id) return true;
    const village = user.village_town || user.vco_city;
    if (village && sameText(order.village, village)) return true;
    // Hub or village data is often missing, so own district is the outer limit: a
    // parcel must not be stranded because a village name is spelled differently.
    return orderTouchesDistrict(order, user.district);
  }

  if (role === 'Hub Manager') {
    const hubs = await managedHubIds(db, user);
    if (hubs.length) return orderAtHubs(order, hubs);
    return orderTouchesDistrict(order, homeDistrict(user));
  }

  if (DISTRICT_ROLES.has(role)) {
    if (orderTouchesDistrict(order, homeDistrict(user))) return true;
    const hubs = await managedHubIds(db, user);
    return orderAtHubs(order, hubs);
  }

  if (REGION_ROLES.has(role)) {
    const districts = await regionDistricts(db, user);
    if (!districts || !districts.length || !order.district) return true;
    return districts.some((d) => orderTouchesDistrict(order, d));
  }

  return false;
}

/**
 * May this hub staffer handle a parcel AT a hub: book it in, or name its last-mile agent?
 * Stricter than orderInScope: custody belongs to the receiving hub, so an Incharge of hub
 * A cannot act on a parcel bound for hub B even in the same district. hubQueueFilter is
 * the same rule as a list filter; change them together.
 */
async function hubMayReceive(db, user, order) {
  if (COMPANY_WIDE_ROLES.has(user.admin_role) || REGION_ROLES.has(user.admin_role)) {
    return orderInScope(db, user, order);
  }
  if (user.admin_role === 'District Manager') return orderInScope(db, user, order);
  const hubs = await managedHubIds(db, user);
  if (hubs.length && order.delivery_hub_id) return hubs.includes(order.delivery_hub_id);
  return orderTouchesDistrict(order, homeDistrict(user));
}

/**
 * PostgREST .or() terms for the hub queue of someone who runs `hubs`: parcels bound for
 * those hubs or passing through them, plus parcels no hub was named for that start or end in their district.
 */
function hubQueueFilter(user, hubs) {
  const list = hubs.join(',');
  const terms = [
    `delivery_hub_id.in.(${list})`,
    // Passing through on the way to another hub (utils/hubStops).
    `and(status.eq."In Transit",or(pickup_hub_id.in.(${list}),stop_hub_id.in.(${list}),next_hub_id.in.(${list})))`,
  ];
  const district = String(homeDistrict(user) || '').replace(/"/g, '');
  if (district) {
    terms.push(
      `and(delivery_hub_id.is.null,or(district.eq."${district}",delivery_address->>district.eq."${district}"))`,
    );
  }
  return terms.join(',');
}

/** Narrow a `users` query to the staffer's geography. Company-wide roles pass through. */
function scopeUsersQuery(query, user) {
  if (COMPANY_WIDE_ROLES.has(user.admin_role)) return query;
  if (REGION_ROLES.has(user.admin_role)) return user.state ? query.eq('state', user.state) : query;
  const district = homeDistrict(user);
  return district ? query.eq('district', district) : query;
}

/** May this staffer act on this seller or consumer? Fail closed on a failed read. */
async function userInGeo(db, actor, targetId) {
  if (COMPANY_WIDE_ROLES.has(actor.admin_role)) return true;
  const { data, error } = await db
    .from('users').select('district, state').eq('id', targetId).maybeSingle();
  if (error || !data) return false;
  if (REGION_ROLES.has(actor.admin_role)) return !actor.state || !data.state || sameText(actor.state, data.state);
  const district = homeDistrict(actor);
  return !district || !data.district || sameText(district, data.district);
}

/** Districts a report may cover: null = the whole company. */
async function reportDistricts(db, user) {
  if (COMPANY_WIDE_ROLES.has(user.admin_role)) return null;
  const region = await regionDistricts(db, user);
  if (region) return region;
  const district = homeDistrict(user);
  return district ? [district] : null;
}

module.exports = {
  COMPANY_WIDE_ROLES,
  REGION_ROLES,
  DISTRICT_ROLES,
  canOverrideStatus,
  deliveryDistrict,
  homeDistrict,
  orderInScope,
  hubMayReceive,
  hubQueueFilter,
  regionDistricts,
  managedHubIds,
  hubInchargeIds,
  scopeUsersQuery,
  userInGeo,
  reportDistricts,
};
