// ── On duty: one answer (AGT-07) ─────────────────────────────────────────────
//
// On duty = checked in today (IST) and not checked out, in staff_attendance. Managers,
// dashboards and the agent picker all read this. The older "Ready" switch
// (users.available_date) decided the picker on its own, so an agent who had checked in
// was still hidden, and one who had gone home was still offered.

const FIELD_ROLES = ['VCO', 'Delivery Agent', 'Hub Incharge', 'Hub Manager'];
const isFieldStaff = (u) => u.role === 'admin' && FIELD_ROLES.includes(u.admin_role);

const istDate = (now = new Date()) => new Date(now.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/** Which of these users are on duty now. Throws when it cannot be read: "nobody" would
 *  be a wrong answer, not a safe one. */
async function onDutyIds(db, userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return new Set();
  const { data, error } = await db
    .from('staff_attendance')
    .select('user_id, checked_in_at, checked_out_at')
    .eq('work_date', istDate())
    .in('user_id', ids);
  if (error) throw new Error(error.message);
  return new Set((data || []).filter((r) => r.checked_in_at && !r.checked_out_at).map((r) => r.user_id));
}

/** Go on duty. A location also becomes the user's current position, which the picker
 *  measures distance from. Returns { data } or { error }. */
async function checkIn(db, user, { lat, lng } = {}) {
  const now = new Date().toISOString();
  const located = typeof lat === 'number' && typeof lng === 'number';
  const row = {
    user_id: user.id,
    work_date: istDate(),
    checked_in_at: now,
    checked_out_at: null, // a fresh check-in clears any earlier check-out that day
    district: user.district || null,
    admin_role: user.admin_role || null,
    ...(located ? { check_in_lat: lat, check_in_lng: lng } : {}),
  };
  const res = await db
    .from('staff_attendance').upsert(row, { onConflict: 'user_id,work_date' }).select().single();
  if (!res.error && located) {
    const { error } = await db
      .from('users').update({ agent_lat: lat, agent_lng: lng, agent_loc_at: now }).eq('id', user.id);
    if (error) console.error(`check-in: position of ${user.id} not saved:`, error.message);
  }
  return res;
}

/** Go off duty. `data` is null when they had not checked in today. */
function checkOut(db, user) {
  return db
    .from('staff_attendance')
    .update({ checked_out_at: new Date().toISOString() })
    .eq('user_id', user.id)
    .eq('work_date', istDate())
    .not('checked_in_at', 'is', null)
    .select()
    .maybeSingle();
}

module.exports = { FIELD_ROLES, isFieldStaff, istDate, onDutyIds, checkIn, checkOut };
