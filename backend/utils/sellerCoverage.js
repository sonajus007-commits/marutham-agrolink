// Who will collect from a seller? (SEL-05)
//
// A seller whose village no VCO works can sell, be paid, and pack, and the parcel then
// sits in nobody's queue. This answers the question BEFORE they are approved.
//
// The rule is the VCO queue's own (utils/vcoArea): the seller's village is the VCO's or one
// of their service villages, OR its pickup hub is the VCO's hub.
//
// The pickup hub is utils/hubResolver's answer (the taluk's oldest office), computed here
// for a whole list of sellers in one read.

const { inChunks, fetchAll } = require('./paging');
const { coversPlace } = require('./vcoArea');

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const hubKey = (r) => [r.state, r.district, r.taluk].join('|');

function describe(seller, vcos, hub) {
  const matches = [];
  for (const v of vcos) {
    const via = coversPlace(v, {
      village: seller.village_town, district: seller.district, taluk: seller.taluk, hubId: hub && hub.id,
    });
    if (via) matches.push({ id: v.id, name: `${v.fname || ''} ${v.lname || ''}`.trim(), via });
  }
  return {
    served: matches.length > 0,
    vcos: matches,
    hub: hub ? { id: hub.id, name: hub.name } : null,
    // Tells "nobody works this district" from "someone nearby could be given this village".
    district_vcos: vcos.filter((v) => norm(v.district) && norm(v.district) === norm(seller.district)).length,
  };
}

/** Coverage for each seller: Map of seller id → { served, vcos, hub, district_vcos }. Throws on a failed read. */
async function coverageFor(db, sellers) {
  const out = new Map();
  if (!sellers.length) return out;

  const taluks = [...new Set(sellers.map((s) => s.taluk).filter(Boolean))];
  const [staff, hubRows] = await Promise.all([
    fetchAll(() => db
      .from('users')
      .select('id, fname, lname, district, village_town, vco_city, hub_id, service_areas, service_villages')
      .eq('role', 'admin').eq('admin_role', 'VCO').eq('status', 'active').is('deleted_at', null)
      .order('id')),
    inChunks(taluks, (chunk) => db
      .from('hubs')
      .select('id, name, state, district, taluk')
      .eq('hub_type', 'taluk').eq('is_active', true).in('taluk', chunk)
      .order('created_at', { ascending: true }).order('id')),
  ]);
  if (staff.error) throw new Error(`VCO lookup failed: ${staff.error.message}`);
  if (hubRows.error) throw new Error(`Hub lookup failed: ${hubRows.error.message}`);

  const hubs = new Map();
  hubRows.data.forEach((h) => { if (!hubs.has(hubKey(h))) hubs.set(hubKey(h), h); });
  sellers.forEach((s) => {
    const hub = s.state && s.district && s.taluk ? hubs.get(hubKey(s)) : null;
    out.set(s.id, describe(s, staff.data, hub || null));
  });
  return out;
}

/**
 * The same, for a screen or a decision that must still work when the check cannot run:
 * a failed read is logged and gives null, which callers must show as "not checked" and
 * never as "covered".
 */
async function coverageOrNull(db, sellers) {
  try {
    return await coverageFor(db, sellers);
  } catch (e) {
    console.error('sellerCoverage:', e.message);
    return null;
  }
}

module.exports = { coverageFor, coverageOrNull };
