import { describe, it, expect } from 'vitest';
import {
  isOrderCancelled,
  isOrderActive,
  canCancelOrder,
  canRequestReturn,
  returnWindowHoursLeft,
  groupConsumerOrders,
  groupSellerOrders,
  sellerRejectKind,
  sellerDeclineNote,
  acceptMinutesLeft,
  displayStatus,
  groupOrders,
  deriveAgentStats,
  deriveOrderCharges,
  itemLineTotal,
  CANCELLABLE_STATUSES,
  RETURN_WINDOW_HOURS,
  type Order,
} from './orders';

const order = (o: Partial<Order>): Order => ({ id: 'o1', status: 'Order Placed', ...o }) as Order;
const HOUR = 3600e3;

describe('isOrderCancelled', () => {
  // GET /orders (list) omits the `cancelled` column; cancel writes status='Cancelled'.
  // Checking only one of the two misclassifies orders on whichever endpoint lacks it.
  it('detects the `cancelled` flag from the detail endpoint', () => {
    expect(isOrderCancelled(order({ cancelled: true, status: 'Packaged' }))).toBe(true);
  });

  it('detects status="Cancelled" from the list endpoint, which has no `cancelled`', () => {
    expect(isOrderCancelled(order({ status: 'Cancelled' }))).toBe(true);
  });

  it('leaves live orders alone', () => {
    expect(isOrderCancelled(order({ status: 'Packaged' }))).toBe(false);
  });
});

describe('isOrderActive', () => {
  it('a cancelled order is never active, even without the `cancelled` flag', () => {
    // Regression: `!o.cancelled && status !== 'Delivered'` put this in "Active Orders".
    expect(isOrderActive(order({ status: 'Cancelled' }))).toBe(false);
  });

  it('delivered is not active', () => {
    expect(isOrderActive(order({ status: 'Delivered' }))).toBe(false);
  });

  it('in-flight is active', () => {
    expect(isOrderActive(order({ status: 'Out for Delivery' }))).toBe(true);
  });
});

describe('canCancelOrder', () => {
  it.each(CANCELLABLE_STATUSES)('allows cancelling at "%s"', (status) => {
    expect(canCancelOrder(order({ status }))).toBe(true);
  });

  it.each(['VCO Verified', 'Picked Up', 'In Transit', 'At Hub', 'Out for Delivery', 'Delivered'])(
    'refuses once the order has moved to "%s"',
    (status) => {
      expect(canCancelOrder(order({ status }))).toBe(false);
    },
  );

  it('refuses to cancel an already-cancelled order', () => {
    expect(canCancelOrder(order({ status: 'Cancelled' }))).toBe(false);
    expect(canCancelOrder(order({ status: 'Packaged', cancelled: true }))).toBe(false);
  });
});

describe('canRequestReturn', () => {
  const now = Date.parse('2026-07-09T12:00:00Z');
  const delivered = (hoursAgo: number, extra: Partial<Order> = {}) =>
    order({
      status: 'Delivered',
      delivered_at: new Date(now - hoursAgo * HOUR).toISOString(),
      ...extra,
    });

  it('allows a return inside the window', () => {
    expect(canRequestReturn(delivered(2), now)).toBe(true);
  });

  it('refuses once the window has closed', () => {
    expect(canRequestReturn(delivered(RETURN_WINDOW_HOURS + 1), now)).toBe(false);
  });

  it('refuses a second return', () => {
    expect(canRequestReturn(delivered(2, { return_id: 'r1' }), now)).toBe(false);
  });

  it('refuses an undelivered order', () => {
    expect(canRequestReturn(order({ status: 'Packaged' }), now)).toBe(false);
  });

  it('refuses a cancelled order', () => {
    expect(canRequestReturn(delivered(2, { cancelled: true }), now)).toBe(false);
  });

  it('refuses a list-shaped order, which carries no delivered_at', () => {
    expect(canRequestReturn(order({ status: 'Delivered' }), now)).toBe(false);
  });

  it('reports the hours remaining', () => {
    expect(returnWindowHoursLeft(delivered(4), now)).toBeCloseTo(20);
    expect(returnWindowHoursLeft(delivered(99), now)).toBe(0);
  });
});

describe('groupConsumerOrders', () => {
  const orders = [
    order({ id: 'a', status: 'Order Placed' }),
    order({ id: 'b', status: 'Delivered' }),
    order({ id: 'c', status: 'Cancelled' }),
    order({ id: 'd', status: 'Packaged', cancelled: true }),
  ];
  const g = groupConsumerOrders(orders);

  it('counts only in-flight orders as active', () => {
    expect(g.active.map((o) => o.id)).toEqual(['a']);
  });

  it('puts delivered and cancelled orders in the past', () => {
    expect(g.past.map((o) => o.id)).toEqual(['b', 'c', 'd']);
  });

  it('every order lands in exactly one of active | past', () => {
    orders.forEach((o) => {
      expect(Number(g.active.includes(o)) + Number(g.past.includes(o))).toBe(1);
    });
  });
});

describe('deriveOrderCharges', () => {
  // Postgres numerics arrive as strings.
  const o = order({
    item_total: '88.20',
    handling: '0.00',
    delivery: '30.00',
    total: '118.20',
    saved: '16.80',
  });

  it('splits a persisted order back into its charge lines', () => {
    expect(deriveOrderCharges(o)).toEqual({
      itemTotal: 88.2,
      handling: 0,
      marketFee: 0,
      delivery: 30,
      total: 118.2,
      saved: 16.8,
    });
  });

  it('recovers the flat multi-farmer fee as the residual', () => {
    const multi = order({ item_total: '100', handling: '0', delivery: '25', total: '135' });
    expect(deriveOrderCharges(multi).marketFee).toBe(10);
  });

  it('floors float noise so a fee-free order shows no market fee', () => {
    const noisy = order({
      item_total: '88.20',
      handling: '0',
      delivery: '30',
      total: '118.2000001',
    });
    expect(deriveOrderCharges(noisy).marketFee).toBe(0);
  });

  it('ignores the market_fee column, which is platform margin, not a customer charge', () => {
    // Real row: market_fee = 4.20 while the consumer-facing fee is 0.
    const withColumn = order({
      item_total: '88.20',
      handling: '0',
      delivery: '30',
      total: '118.20',
      market_fee: '4.20',
    });
    expect(deriveOrderCharges(withColumn).marketFee).toBe(0);
  });

  it('charge lines add up to the total', () => {
    const c = deriveOrderCharges(
      order({ item_total: '100', handling: '5', delivery: '25', total: '140' }),
    );
    expect(c.itemTotal + c.handling + c.marketFee + c.delivery).toBeCloseTo(c.total);
  });

  it('treats missing money fields as zero', () => {
    expect(deriveOrderCharges(order({}))).toEqual({
      itemTotal: 0,
      handling: 0,
      marketFee: 0,
      delivery: 0,
      total: 0,
      saved: 0,
    });
  });
});

describe('itemLineTotal', () => {
  it('coerces the numeric-as-string price', () => {
    expect(itemLineTotal({ name: 'Brinjal', qty: 3, price: '29.40' })).toBeCloseTo(88.2);
  });

  it('handles a numeric price', () => {
    expect(itemLineTotal({ name: 'x', qty: 2, price: 10 })).toBe(20);
  });

  it('treats a missing price as zero rather than NaN', () => {
    expect(itemLineTotal({ name: 'x', qty: 2 })).toBe(0);
  });
});

/* The agent screen's queues. 'At Hub' is the one that matters: on the hub lane the
 * Incharge assigns a last-mile agent and THAT AGENT scans their own pickup, so it
 * must be an actionable queue. It used to sit in the view-only inProgress list,
 * which left an assigned agent looking at an order with no button to collect it. */
describe('groupOrders — the agent queues', () => {
  it('puts an At Hub order in the actionable collect queue, not view-only', () => {
    const q = groupOrders([order({ status: 'At Hub', route: 'hub' })]);
    expect(q.toCollect).toHaveLength(1);
    expect(q.inProgress).toHaveLength(0);
  });

  it('leaves In Transit view-only — that leg is received by hub staff, not an agent', () => {
    const q = groupOrders([order({ status: 'In Transit', route: 'hub' })]);
    expect(q.inProgress).toHaveLength(1);
    expect(q.toCollect).toHaveLength(0);
  });

  it('routes each remaining status to exactly one actionable queue', () => {
    const q = groupOrders([
      order({ id: 'a', status: 'Packed' }),
      order({ id: 'b', status: 'VCO Verified' }),
      order({ id: 'c', status: 'Picked Up' }),
      order({ id: 'd', status: 'Out for Delivery' }),
      order({ id: 'e', status: 'Delivered' }),
    ]);
    expect(q.toVerify.map((o) => o.id)).toEqual(['a']);
    expect(q.toPickUp.map((o) => o.id)).toEqual(['b']);
    expect(q.inTransit.map((o) => o.id)).toEqual(['c']);
    expect(q.toDeliver.map((o) => o.id)).toEqual(['d']);
    expect(q.delivered.map((o) => o.id)).toEqual(['e']);
  });

  it('a cancelled order is in no actionable queue', () => {
    const q = groupOrders([order({ status: 'At Hub', route: 'hub', cancelled: true })]);
    expect(q.toCollect).toHaveLength(0);
  });

  // A parcel waiting at the hub is work the agent has to do, so it must be counted.
  it("counts an agent's hub collections in their queue stat", () => {
    const q = groupOrders([order({ status: 'At Hub', route: 'hub' })]);
    expect(deriveAgentStats(q, false).queue).toBe(1);
    expect(deriveAgentStats(q, true).queue).toBe(0); // a VCO does not work the hub
  });
});

describe('groupSellerOrders — the seller Orders tab split', () => {
  const now = Date.now();
  const orders = [
    order({
      id: 'late',
      status: 'Order Received',
      accept_deadline: new Date(now + 2 * HOUR).toISOString(),
    }),
    order({
      id: 'soon',
      status: 'Order Received',
      accept_deadline: new Date(now + 0.5 * HOUR).toISOString(),
    }),
    order({ id: 'acc', status: 'Order Accepted' }),
    order({ id: 'packed', status: 'Packed' }),
    order({ id: 'del', status: 'Delivered' }),
    order({ id: 'can', status: 'Cancelled' }),
    order({ id: 'flag', status: 'Order Received', cancelled: true }),
  ];
  const g = groupSellerOrders(orders);

  it('puts new orders in toAccept, soonest deadline first', () => {
    expect(g.toAccept.map((o) => o.id)).toEqual(['soon', 'late']);
  });
  it('puts accepted orders in toPack', () => {
    expect(g.toPack.map((o) => o.id)).toEqual(['acc']);
  });
  it('treats any cancelled order as rejected, even with a stale status', () => {
    expect(g.rejected.map((o) => o.id)).toEqual(['can', 'flag']);
  });
  it('keeps packed-onward and delivered orders out of the seller queues', () => {
    expect(g.inProgress.map((o) => o.id)).toEqual(['packed']);
    expect(g.delivered.map((o) => o.id)).toEqual(['del']);
  });
});

describe('seller rejection reasons', () => {
  it('reads who caused the rejection from cancel_reason', () => {
    expect(sellerRejectKind(order({ cancel_reason: 'Declined by seller: sold out' }))).toBe(
      'declined',
    );
    expect(sellerRejectKind(order({ cancel_reason: 'Declined by seller.' }))).toBe('declined');
    expect(
      sellerRejectKind(order({ cancel_reason: 'Rejected at collection: Poor quality.' })),
    ).toBe('collection');
    expect(
      sellerRejectKind(
        order({
          cancel_reason: 'Auto-cancelled — the seller did not accept within the 2-hour window.',
        }),
      ),
    ).toBe('missed');
    expect(sellerRejectKind(order({ cancel_reason: 'Changed my mind' }))).toBe('other');
    expect(sellerRejectKind(order({}))).toBe('other');
  });
  it("extracts the seller's own decline note", () => {
    expect(sellerDeclineNote(order({ cancel_reason: 'Declined by seller: crop damaged' }))).toBe(
      'crop damaged',
    );
    expect(sellerDeclineNote(order({ cancel_reason: 'Declined by seller.' }))).toBe('');
  });
  it('counts whole minutes to the accept deadline, never negative', () => {
    const now = Date.now();
    expect(
      acceptMinutesLeft(order({ accept_deadline: new Date(now + 90.5 * 60e3).toISOString() }), now),
    ).toBe(90);
    expect(
      acceptMinutesLeft(order({ accept_deadline: new Date(now - HOUR).toISOString() }), now),
    ).toBe(0);
    expect(acceptMinutesLeft(order({}), now)).toBeNull();
  });
});

describe('displayStatus — what the pill says', () => {
  it('shows Partially Accepted only for an accepted parcel with declined lines', () => {
    expect(displayStatus(order({ status: 'Order Accepted', partially_accepted: true }))).toBe(
      'Partially Accepted',
    );
    expect(displayStatus(order({ status: 'Order Accepted' }))).toBe('Order Accepted');
    // Once it moves on, the raw status leads again (packing is what matters next).
    expect(displayStatus(order({ status: 'Packed', partially_accepted: true }))).toBe('Packed');
  });
  it('a cancelled order reads Cancelled whatever else it carries', () => {
    expect(
      displayStatus(order({ status: 'Order Accepted', partially_accepted: true, cancelled: true })),
    ).toBe('Cancelled');
  });
  it('honours an optimistic raw status passed by the caller', () => {
    expect(
      displayStatus(
        order({ status: 'Order Received', partially_accepted: true }),
        'Order Accepted',
      ),
    ).toBe('Partially Accepted');
  });
});
