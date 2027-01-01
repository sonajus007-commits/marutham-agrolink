// Where a field worker is, as far as we can still say (AGT-08).
//
// A saved position never expired, so "2 km away" could be measured from where someone stood
// last week, and a customer's map could show it as live. A position now counts only while
// it is recent; an old one is treated as not known.

const platform = require('../config/platform');
const { toCoord } = require('./geo');

/** Statuses in which an agent is carrying the parcel. */
const ON_ROAD = ['Picked Up', 'Out for Delivery'];

/** { lat, lng } when the position in `row` is at most `maxAgeMin` old, else null. */
function recentPosition(row, maxAgeMin = platform.dispatch.positionMaxAgeMin, now = Date.now()) {
  if (!row || !row.agent_loc_at) return null;
  const lat = toCoord(row.agent_lat);
  const lng = toCoord(row.agent_lng);
  const age = now - new Date(row.agent_loc_at).getTime();
  return lat === null || lng === null || !(age <= maxAgeMin * 60e3) ? null : { lat, lng };
}

/** Is this person carrying a parcel now? Throws when it cannot be read. */
async function carryingParcel(db, userId) {
  const { data, error } = await db
    .from('orders')
    .select('id')
    .in('status', ON_ROAD)
    .eq('cancelled', false)
    .or(`agent_id.eq.${userId},collection_agent_id.eq.${userId}`)
    .limit(1);
  if (error) throw new Error(error.message);
  return (data || []).length > 0;
}

module.exports = { ON_ROAD, recentPosition, carryingParcel };
