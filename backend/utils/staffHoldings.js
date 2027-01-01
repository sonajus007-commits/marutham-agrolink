// ── What a staff member still has before they are blocked or removed (ADM-07) ─
//
//   in_hand — parcels physically with them. Only they can hand these over.
//   jobs    — parcels assigned to them but not collected; anyone else can take these.
//   cod     — cash they took at the door in the last few days. There is no hand-over
//             record yet (DEC-10), so this is a question for the admin, not a balance.

const { LEG_COLS, clearFields, fullName } = require('./agentAssignment');
const { SPLIT_ROUTE } = require('./orderSplit');
const { hubInchargeIds } = require('./scope');
const { notifyMany } = require('./notifications');

const COD_DAYS = 7;
const COLS = 'id, code, status, route, cancelled, stop_hub_id, pickup_hub_id, delivery_hub_id, ' +
  'agent_id, agent_assign_status, agent_assigned_by, ' +
  'collection_agent_id, collection_assign_status, collection_assigned_by';

/** The leg of `order` this user is tied to, and whether the parcel is with them. */
function tieTo(order, userId) {
  if (order.agent_id === userId) {
    if (['Picked Up', 'Out for Delivery'].includes(order.status)) return { leg: 'agent', inHand: true };
    return { leg: 'agent', inHand: false };
  }
  if (order.collection_agent_id === userId) {
    if (order.status === 'In Transit' && order.stop_hub_id) return null; // a hub on the way took it
    if (order.status === 'In Transit') return { leg: 'collection', inHand: true };
    if (order.status === 'VCO Verified') return { leg: 'collection', inHand: false };
  }
  return null; // e.g. they brought it to the hub, and the hub has it now
}

/** Throws when it cannot be read: an unreadable answer must not look like "nothing". */
async function holdingsOf(db, userId) {
  const open = (col) => db
    .from('orders').select(COLS)
    .eq(col, userId).eq('cancelled', false).neq('route', SPLIT_ROUTE)
    .not('status', 'in', '("Delivered","Cancelled")');
  const since = new Date(Date.now() - COD_DAYS * 24 * 3600 * 1000).toISOString();
  const [direct, carried, cod] = await Promise.all([
    open('agent_id'),
    open('collection_agent_id'),
    db.from('orders').select('id, total')
      .eq('agent_id', userId).eq('status', 'Delivered').eq('pay_method', 'Cash on Delivery')
      .gte('delivered_at', since),
  ]);
  const bad = direct.error || carried.error || cod.error;
  if (bad) throw new Error(bad.message);

  const in_hand = [];
  const jobs = [];
  const seen = new Set();
  for (const order of [...(direct.data || []), ...(carried.data || [])]) {
    if (seen.has(order.id)) continue;
    seen.add(order.id);
    const tie = tieTo(order, userId);
    if (tie) (tie.inHand ? in_hand : jobs).push({ order, leg: tie.leg });
  }
  const cash = cod.data || [];
  return { in_hand, jobs, cod_count: cash.length, cod_paise: cash.reduce((s, o) => s + (Number(o.total) || 0), 0) };
}

const isEmpty = (h) => !h.in_hand.length && !h.jobs.length && !h.cod_count;

/** The 409 body: what they hold, and whether the admin may go ahead anyway. */
function holdingBody(h, name, canForce) {
  const parts = [];
  if (h.in_hand.length) parts.push(`${h.in_hand.length} parcel(s) with them`);
  if (h.jobs.length) parts.push(`${h.jobs.length} job(s) not collected yet`);
  if (h.cod_count) parts.push(`cash from ${h.cod_count} delivery(ies) in the last ${COD_DAYS} days`);
  return {
    error: `${name} still has ${parts.join(', ')}.` +
      (canForce ? '' : ' Get the parcels back first. To stop them signing in now, block the account.'),
    reason: 'holding',
    can_force: canForce,
    holdings: {
      in_hand: h.in_hand.map((x) => x.order.code),
      jobs: h.jobs.map((x) => x.order.code),
      cod_count: h.cod_count,
      amount: h.cod_paise, // paise; the money middleware returns rupees
      cod_days: COD_DAYS,
    },
  };
}

/** After the account is stopped: free the uncollected jobs, and tell whoever assigned each
 *  one (else the hub) to re-pick or recover the parcel. Best effort, never throws: the
 *  account change has already committed. */
async function settleHoldings(db, h, user, verb) {
  const name = fullName(user);
  for (const { order, leg, inHand } of [
    ...h.jobs.map((x) => ({ ...x, inHand: false })),
    ...h.in_hand.map((x) => ({ ...x, inHand: true })),
  ]) {
    try {
      const c = LEG_COLS[leg];
      if (!inHand) {
        const { data, error } = await db
          .from('orders')
          .update({ ...clearFields(leg), updated_at: new Date().toISOString() })
          .eq('id', order.id).eq('status', order.status).eq(c.id, user.id)
          .select('id').maybeSingle();
        if (error) { console.error(`Order ${order.id}: release from ${user.id} failed:`, error.message); continue; }
        if (!data) continue; // moved on meanwhile
      }
      const { error: he } = await db.from('order_history').insert({
        order_id: order.id,
        label: inHand ? 'Agent account stopped' : 'Agent removed from job',
        note: inHand
          ? `${name}'s account was ${verb} while they still had this parcel.`
          : `${name}'s account was ${verb}, so this job needs another agent.`,
      });
      if (he) console.error(`Order ${order.id}: holdings history failed:`, he.message);

      const assigner = order[c.by] && order[c.by] !== user.id ? order[c.by] : null;
      const hub = inHand || !assigner
        ? await hubInchargeIds(db, order.delivery_hub_id || order.pickup_hub_id)
        : [];
      await notifyMany([assigner, ...hub].filter((id) => id && id !== user.id), {
        type: inHand ? 'parcel_with_stopped_agent' : 'agent_job_released',
        title: inHand ? 'Recover a parcel' : 'Assign another agent',
        body: inHand
          ? `${name}'s account was ${verb}, and order ${order.code} is still with them. Please get it back.`
          : `${name}'s account was ${verb}. Order ${order.code} needs another agent.`,
        data: { order_id: order.id, code: order.code, leg },
      });
    } catch (e) {
      console.error(`Order ${order.id}: settle holdings failed:`, e.message);
    }
  }
}

module.exports = { holdingsOf, isEmpty, holdingBody, settleHoldings, tieTo };
