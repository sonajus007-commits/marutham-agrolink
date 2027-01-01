// Where a VCO works: their village, their service villages, and their hub (VCO-07).
//
// These three decide whose queue a parcel lands in (GET /orders, the daily schedule), who is
// alerted about it (utils/collectionNotify) and whether a seller counts as covered before
// approval (utils/sellerCoverage). They used to disagree: service villages drove alerts only,
// so a VCO could be told about a parcel that never appeared on their list.

const { coversLocation } = require('./agentCoverage');

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const homeVillage = (v) => v.village_town || v.vco_city || null;
// A value inside a PostgREST or() filter: quotes would end it, wildcards would widen it.
const safe = (v) => String(v == null ? '' : v).replace(/["\\%*_]/g, '').trim();

/** Every service village, structured and legacy, without repeats. */
function serviceVillages(vco) {
  const areas = Array.isArray(vco.service_areas) ? vco.service_areas : [];
  const all = [
    ...areas.flatMap((a) => (a && Array.isArray(a.villages) ? a.villages : [])),
    ...(Array.isArray(vco.service_villages) ? vco.service_villages : []),
  ];
  const seen = new Map();
  all.forEach((v) => { if (norm(v) && !seen.has(norm(v))) seen.set(norm(v), String(v).trim()); });
  return [...seen.values()];
}

/** How this VCO covers a place: 'village', 'area', 'hub', or null. */
function coversPlace(vco, { village, district, taluk, hubId } = {}) {
  // The same village name in another district is another village.
  const sameDistrict = !norm(vco.district) || !norm(district) || norm(vco.district) === norm(district);
  if (norm(village) && sameDistrict) {
    if (norm(homeVillage(vco)) === norm(village)) return 'village';
    if (coversLocation(vco, village, taluk).cv) return 'area';
  }
  return hubId && vco.hub_id === hubId ? 'hub' : null;
}

/** The or() terms selecting the orders on this VCO's collection list. Empty = nothing. */
function vcoQueueTerms(vco) {
  const terms = [];
  const home = safe(homeVillage(vco));
  if (home) terms.push(`village.eq."${home}"`);
  if (vco.hub_id) terms.push(`pickup_hub_id.eq.${vco.hub_id}`);
  const villages = serviceVillages(vco).map(safe).filter(Boolean);
  if (villages.length) {
    const any = `or(${villages.map((v) => `village.ilike."${v}"`).join(',')})`;
    const district = safe(vco.district);
    terms.push(district ? `and(district.eq."${district}",${any})` : any);
  }
  return terms;
}

/** Validate and tidy [{ taluk, villages[] }]. Returns { areas } or { error }. */
function parseServiceAreas(raw) {
  if (!Array.isArray(raw) || raw.length > 50) {
    return { error: 'Coverage must be a list of up to 50 taluks.' };
  }
  const areas = [];
  for (const a of raw) {
    const taluk = a && typeof a.taluk === 'string' ? a.taluk.trim() : '';
    if (!taluk) return { error: 'Each covered area needs a taluk.' };
    const villages = Array.isArray(a.villages)
      ? [...new Set(a.villages.map((v) => String(v).trim()).filter(Boolean))].slice(0, 200)
      : [];
    areas.push({ taluk, villages });
  }
  return { areas };
}

const MAX_VCO_VILLAGES = 60; // they all go into one query's address
/** A VCO's service areas: as above, and naming at least one village. */
function parseVcoAreas(raw) {
  const r = parseServiceAreas(raw);
  if (r.error) return r;
  const n = serviceVillages({ service_areas: r.areas }).length;
  if (!n) return { error: 'Add at least one village this VCO collects from.' };
  if (n > MAX_VCO_VILLAGES) return { error: `A VCO can have up to ${MAX_VCO_VILLAGES} villages.` };
  return r;
}

/**
 * Parcels enter through a taluk hub, so that is the only kind a VCO can belong to: one tied
 * to a district's main hub is never matched to any order. Returns null when fine, else
 * { status, error }.
 */
async function vcoHubProblem(db, hubId, district) {
  if (!hubId) return { status: 400, error: 'Choose the hub this VCO works from.' };
  const { data: hub, error } = await db
    .from('hubs').select('id, hub_type, district, is_active').eq('id', hubId).maybeSingle();
  if (error) {
    console.error('VCO hub lookup failed:', error.message);
    return { status: 500, error: 'Could not verify the selected hub.' };
  }
  if (!hub) return { status: 400, error: 'That hub does not exist.' };
  if (hub.hub_type !== 'taluk') return { status: 400, error: 'Choose a taluk hub. Orders never enter through a main hub.' };
  if (hub.is_active === false) return { status: 400, error: 'That hub is switched off. Choose another.' };
  if (norm(district) && norm(hub.district) !== norm(district)) {
    return { status: 400, error: 'That hub is in another district.' };
  }
  return null;
}

/**
 * Add `setup_missing` (any of 'hub', 'area') to each VCO in `users`, for the admin screens.
 * Best-effort: if the hubs cannot be read, only a hub that is not set at all is reported.
 */
async function flagVcoSetup(db, users) {
  const vcos = (users || []).filter((u) => u.role === 'admin' && u.admin_role === 'VCO');
  if (!vcos.length) return users;
  const ids = [...new Set(vcos.map((v) => v.hub_id).filter(Boolean))];
  let good = new Set(ids);
  if (ids.length) {
    const { data, error } = await db
      .from('hubs').select('id').in('id', ids).eq('hub_type', 'taluk').eq('is_active', true);
    if (error) console.error('VCO setup hub check failed:', error.message);
    else good = new Set((data || []).map((h) => h.id));
  }
  vcos.forEach((v) => {
    v.setup_missing = [
      ...(v.hub_id && good.has(v.hub_id) ? [] : ['hub']),
      ...(serviceVillages(v).length ? [] : ['area']),
    ];
  });
  return users;
}

module.exports = {
  coversPlace, vcoQueueTerms, serviceVillages, parseServiceAreas, parseVcoAreas, vcoHubProblem, flagVcoSetup,
};
