import { describe, it, expect } from 'vitest';
import {
  isQueueableMethod,
  isDuplicate,
  classifyReplay,
  applyDecision,
  shouldStopFlush,
  inReplayOrder,
  pendingEntries,
  refusedEntries,
  MAX_ATTEMPTS,
  type QueuedRequest,
} from './offlineQueue';

const entry = (over: Partial<QueuedRequest> = {}): QueuedRequest => ({
  id: 'a',
  method: 'POST',
  path: '/x',
  createdAt: 1,
  attempts: 0,
  ...over,
});

describe('isQueueableMethod', () => {
  it('queues only mutating methods', () => {
    for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) expect(isQueueableMethod(m)).toBe(true);
    expect(isQueueableMethod('GET')).toBe(false); // a stale read is worthless
  });
});

describe('isDuplicate', () => {
  it('collapses two enqueues that share an idempotency key', () => {
    const q = [entry({ id: 'a', key: 'pin-farm-u1' })];
    expect(isDuplicate(q, 'pin-farm-u1')).toBe(true);
    expect(isDuplicate(q, 'pin-farm-u2')).toBe(false);
  });
  it('ignores a refused entry, so a fresh attempt after a refusal goes out', () => {
    const q = [entry({ key: 'scan-o1-4', refused: { status: 409, message: '', at: 1 } })];
    expect(isDuplicate(q, 'scan-o1-4')).toBe(false);
  });
  it('treats a keyless enqueue as always distinct', () => {
    expect(isDuplicate([entry({ key: undefined })], undefined)).toBe(false);
  });
});

describe('classifyReplay', () => {
  it('null (never reached the server) is offline', () => {
    expect(classifyReplay(null)).toBe('offline');
  });
  it('2xx is done', () => {
    expect(classifyReplay(200)).toBe('done');
    expect(classifyReplay(201)).toBe('done');
  });
  it('5xx / 408 / 429 are transient retries', () => {
    expect(classifyReplay(500)).toBe('retry');
    expect(classifyReplay(503)).toBe('retry');
    expect(classifyReplay(408)).toBe('retry');
    expect(classifyReplay(429)).toBe('retry');
  });
  it('other 4xx is a permanent refusal', () => {
    expect(classifyReplay(400)).toBe('refused');
    expect(classifyReplay(403)).toBe('refused');
    expect(classifyReplay(409)).toBe('refused');
  });
  it('401 holds the write for the next sign-in instead of refusing it', () => {
    // An expired session says nothing about the write; refusing it would lose a
    // confirmed delivery just because the token ran out in a dead zone.
    expect(classifyReplay(401)).toBe('hold');
  });
});

describe('applyDecision', () => {
  it('done removes the entry', () => {
    const q = [entry({ id: 'a' }), entry({ id: 'b' })];
    expect(applyDecision(q, 'a', 'done').map((e) => e.id)).toEqual(['b']);
  });
  it('refused KEEPS the entry, marked with why, for the user to review', () => {
    const q = [entry({ id: 'a' }), entry({ id: 'b' })];
    const why = { status: 409, message: 'Order moved', at: 5 };
    const next = applyDecision(q, 'b', 'refused', why);
    expect(next.map((e) => e.id)).toEqual(['a', 'b']);
    expect(next[1].refused).toEqual(why);
    expect(pendingEntries(next).map((e) => e.id)).toEqual(['a']);
    expect(refusedEntries(next).map((e) => e.id)).toEqual(['b']);
  });
  it('hold leaves the queue untouched', () => {
    const q = [entry({ id: 'a' })];
    expect(applyDecision(q, 'a', 'hold')).toEqual(q);
  });
  it('offline leaves the queue untouched', () => {
    const q = [entry({ id: 'a' })];
    expect(applyDecision(q, 'a', 'offline')).toEqual(q);
  });
  it('retry increments attempts without removing', () => {
    const q = [entry({ id: 'a', attempts: 2 })];
    const next = applyDecision(q, 'a', 'retry');
    expect(next).toHaveLength(1);
    expect(next[0].attempts).toBe(3);
  });
  it('retry marks an entry refused once it has exhausted MAX_ATTEMPTS', () => {
    const q = [entry({ id: 'a', attempts: MAX_ATTEMPTS - 1 })];
    const next = applyDecision(q, 'a', 'retry', { status: 500, message: '', at: 1 });
    // a poison request cannot wedge the queue, and it is not silently deleted either
    expect(pendingEntries(next)).toEqual([]);
    expect(refusedEntries(next)[0].refused?.status).toBe(500);
  });
  it('does not mutate the input array', () => {
    const q = [entry({ id: 'a', attempts: 0 })];
    applyDecision(q, 'a', 'retry');
    expect(q[0].attempts).toBe(0);
  });
});

describe('shouldStopFlush', () => {
  it('stops when a replay came back offline or without a session', () => {
    expect(shouldStopFlush('offline')).toBe(true);
    expect(shouldStopFlush('hold')).toBe(true);
    for (const d of ['done', 'refused', 'retry'] as const) expect(shouldStopFlush(d)).toBe(false);
  });
});

describe('inReplayOrder', () => {
  it('replays oldest first so dependent mutations keep their order', () => {
    const q = [
      entry({ id: 'new', createdAt: 30 }),
      entry({ id: 'old', createdAt: 10 }),
      entry({ id: 'mid', createdAt: 20 }),
    ];
    expect(inReplayOrder(q).map((e) => e.id)).toEqual(['old', 'mid', 'new']);
  });
  it('does not mutate the input', () => {
    const q = [entry({ id: 'b', createdAt: 2 }), entry({ id: 'a', createdAt: 1 })];
    inReplayOrder(q);
    expect(q.map((e) => e.id)).toEqual(['b', 'a']);
  });
});
