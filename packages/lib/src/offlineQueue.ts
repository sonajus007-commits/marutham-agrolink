/* Offline write queue — the pure decision core.
 *
 * When a mutation is made with no connectivity (the PWA on a phone, or the
 * Capacitor webview in a dead zone), it is parked in a queue and replayed once
 * the network returns. This module is the DOM-free, storage-free brain of that
 * queue: what may be queued, how to avoid queuing the same action twice, and —
 * when a replay comes back — whether to consider it done, retry it, or give up.
 *
 * Deliberately no IndexedDB, no fetch, no timers here — those live in the
 * api-client glue (offlineStore / offlineSync). Keeping the rules pure means they
 * are unit-tested without a browser and stay portable to React Native, exactly
 * like table.ts and calendar.ts. */

/** HTTP methods a request can carry. Only the mutating ones are ever queued. */
export type QueueMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** A parked write, as stored and replayed. `key` is the caller's idempotency
 *  key: two enqueues with the same key collapse to one, so a double-tap or a
 *  retry loop cannot bank the same mutation twice. */
export interface QueuedRequest {
  id: string;
  method: QueueMethod;
  path: string;
  body?: unknown;
  key?: string;
  createdAt: number;
  attempts: number;
  /** Set when the server REFUSED this write for good (or it ran out of retries).
   *  A refused entry is kept, not deleted, so the person who made it can see what
   *  did not happen: a confirmed cash delivery that vanished silently is how
   *  money goes missing. Refused entries are never replayed again and never count
   *  as "waiting to sync"; the user dismisses them after reading. */
  refused?: { status: number | null; message: string; at: number };
}

/** After a replay attempt, what to do with the entry.
 *  - done:    the server accepted it (2xx) — remove it.
 *  - refused: the server rejected it for good (a 4xx that will never succeed on
 *             replay: a 409 because the order moved, a validation error) — stop
 *             replaying it, but KEEP it, marked refused, for the user to review.
 *  - retry:   a transient failure (5xx, 408, 429) — keep it, count the attempt.
 *  - hold:    the session is not valid (401) — keep it untouched and stop
 *             flushing. The same person signs back in and it goes out then; a
 *             401 says nothing about whether the write itself is acceptable.
 *  - offline: no response at all (still no network) — keep it untouched and stop
 *             flushing; there is no point trying the rest of the queue. */
export type ReplayDecision = 'done' | 'refused' | 'retry' | 'hold' | 'offline';

/** Stop retrying an entry after this many failed attempts (it is then marked
 *  refused for review), so a permanently poisoned request cannot wedge the queue. */
export const MAX_ATTEMPTS = 8;

/** Reads are never queued — a stale read has no value, and replaying it changes
 *  nothing. Only mutations are worth parking. */
export function isQueueableMethod(method: string): boolean {
  return method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
}

/** True when an entry with this idempotency key is already parked. A caller that
 *  passes no key opts out of dedup (every enqueue is distinct). A REFUSED entry
 *  does not count: a fresh attempt after a refusal must go out, not collapse into
 *  the dead entry and silently do nothing. */
export function isDuplicate(queue: QueuedRequest[], key: string | undefined): boolean {
  if (!key) return false;
  return queue.some((q) => q.key === key && !q.refused);
}

/**
 * Classify a replay result into a decision.
 * @param status  the HTTP status the replay returned, or `null` when the request
 *                never reached the server (offline / network error).
 */
export function classifyReplay(status: number | null): ReplayDecision {
  if (status === null) return 'offline'; // never left the device
  if (status >= 200 && status < 300) return 'done';
  // Expired or revoked session: not the write's fault. Hold it for the next sign-in.
  if (status === 401) return 'hold';
  // Transient: server hiccup, timeout, or rate-limit — worth another go later.
  if (status >= 500 || status === 408 || status === 429) return 'retry';
  // Any other 4xx is the server saying "no" in a way replaying won't fix.
  return 'refused';
}

/** Entries still waiting to go out — refused ones are excluded. */
export function pendingEntries(queue: QueuedRequest[]): QueuedRequest[] {
  return queue.filter((q) => !q.refused);
}

/** Entries the server refused, newest first, for the review list. */
export function refusedEntries(queue: QueuedRequest[]): QueuedRequest[] {
  return queue.filter((q) => q.refused).sort((a, b) => b.refused!.at - a.refused!.at);
}

/**
 * Apply a decision to the queue, returning a NEW array (never mutated in place).
 * `retry` increments the attempt count; an entry that has exhausted MAX_ATTEMPTS
 * is marked refused rather than retried forever. `refused` keeps the entry with
 * the server's status and message so the user can see what did not happen.
 */
export function applyDecision(
  queue: QueuedRequest[],
  id: string,
  decision: ReplayDecision,
  why: { status: number | null; message: string; at: number } = {
    status: null,
    message: '',
    at: Date.now(),
  },
): QueuedRequest[] {
  if (decision === 'offline' || decision === 'hold') return queue; // untouched — flush stopped
  if (decision === 'done') return queue.filter((q) => q.id !== id);
  return queue.map((q) => {
    if (q.id !== id) return q;
    if (decision === 'refused') return { ...q, refused: why };
    const attempts = q.attempts + 1;
    return attempts >= MAX_ATTEMPTS ? { ...q, attempts, refused: why } : { ...q, attempts };
  });
}

/** Flushing stops the moment a replay comes back `offline` (the network is gone
 *  again) or `hold` (no valid session): every later entry would fail the same way. */
export function shouldStopFlush(decision: ReplayDecision): boolean {
  return decision === 'offline' || decision === 'hold';
}

/** Replay order: oldest first, so mutations land in the sequence the user made
 *  them (a create before the edit that depends on it). */
export function inReplayOrder(queue: QueuedRequest[]): QueuedRequest[] {
  return [...queue].sort((a, b) => a.createdAt - b.createdAt);
}
