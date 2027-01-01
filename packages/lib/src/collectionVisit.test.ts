import { describe, expect, it } from 'vitest';
import { collectionVisit, istDay, visitSlots } from './collectionVisit';

const at = (s: string) => Date.parse(s);

describe('collection visit', () => {
  it('uses the Indian day, not the UTC one', () => {
    expect(istDay('2027-01-01T20:00:00Z')).toBe('2027-01-02');
  });

  it('offers only windows that have not finished', () => {
    const now = at('2027-01-01T15:00:00+05:30');
    expect(visitSlots(0, now).map((s) => s.from)).toEqual([
      '2027-01-01T08:30:00.000Z',
      '2027-01-01T10:30:00.000Z',
      '2027-01-01T12:30:00.000Z',
    ]);
    expect(visitSlots(1, now)).toHaveLength(7);
    expect(visitSlots(0, at('2027-01-01T21:00:00+05:30'))).toEqual([]);
  });

  it('shows until the parcel is collected, and says when the time has passed', () => {
    const o = {
      status: 'Packed',
      collection_visit_from: '2027-01-01T08:30:00Z',
      collection_visit_to: '2027-01-01T10:30:00Z',
    };
    expect(collectionVisit(o, at('2027-01-01T09:00:00Z'))?.passed).toBe(false);
    expect(collectionVisit(o, at('2027-01-01T11:00:00Z'))?.passed).toBe(true);
    expect(collectionVisit({ ...o, status: 'Order Verified' })).toBeNull();
    expect(collectionVisit({ status: 'Packed' })).toBeNull();
  });
});
