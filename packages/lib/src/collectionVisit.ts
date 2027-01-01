import type { Order } from './orders';

/* The window a VCO gives for collecting a parcel (SEL-20). India has one time zone and the
 * round happens there, so days and hours are Indian whatever the phone is set to. */

/** The Indian calendar day, YYYY-MM-DD. */
export function istDay(at: string | number): string {
  return new Date(new Date(at).getTime() + 330 * 60e3).toISOString().slice(0, 10);
}

/** The collection time to show for a parcel; null once collected, or if none was given. */
export function collectionVisit(
  o: Pick<Order, 'status' | 'collection_visit_from' | 'collection_visit_to'>,
  now = Date.now(),
): { from: string; to: string; passed: boolean } | null {
  const from = o.collection_visit_from;
  const to = o.collection_visit_to;
  if (!from || !to || !['Order Accepted', 'Packed'].includes(String(o.status))) return null;
  return { from, to, passed: new Date(to).getTime() <= now };
}

/** Two-hour windows, 6 am to 8 pm, on the day `dayOffset` from today; finished ones are
 *  left out. */
export function visitSlots(dayOffset: number, now = Date.now()): { from: string; to: string }[] {
  const day = istDay(now + dayOffset * 864e5);
  const at = (h: number) =>
    new Date(`${day}T${String(h).padStart(2, '0')}:00:00+05:30`).toISOString();
  return [6, 8, 10, 12, 14, 16, 18]
    .map((h) => ({ from: at(h), to: at(h + 2) }))
    .filter((s) => new Date(s.to).getTime() > now);
}
