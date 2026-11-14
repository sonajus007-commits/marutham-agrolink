/* Offline write queue — orchestration.
 *
 * Ties the pure rules (@marutham/lib offlineQueue) to durable storage
 * (offlineStore) and the real network (apiFetch). Three jobs:
 *
 *   1. queueWrite / apiFetchOffline — park a mutation that cannot go out now.
 *   2. flushQueue — replay parked mutations, oldest first, deciding done/retry/
 *      drop from the status each replay returns. Stops the moment the network is
 *      gone again.
 *   3. startOfflineSync — flush automatically when the browser (or the Capacitor
 *      webview) reports it is back online, and once on startup.
 *
 * Auth is re-read on every replay (apiFetch reads the token per call), so a
 * mutation queued before a token refresh still goes out with a valid one. This is
 * app-level on purpose, not a service-worker Background Sync: the Capacitor native
 * shell has NO service worker, and the native shell is the whole point. */
import {
  isQueueableMethod,
  classifyReplay,
  applyDecision,
  shouldStopFlush,
  inReplayOrder,
  pendingEntries,
  refusedEntries,
  type QueuedRequest,
  type QueueMethod,
} from '@marutham/lib';
import { apiFetch, ApiError } from './client';
import { getToken } from './session';
import { storeAdd, storeAll, storeReplace, storeClear } from './offlineStore';

/** Thrown by apiFetchOffline when a write could not be sent and was parked
 *  instead. Callers catch it to tell the user "saved — will sync", distinct from
 *  a real ApiError the server returned. */
export class OfflineQueuedError extends Error {
  readonly queued = true;
  readonly entry: QueuedRequest;
  constructor(entry: QueuedRequest) {
    super('Saved on your device — it will sync when you are back online.');
    this.name = 'OfflineQueuedError';
    this.entry = entry;
  }
}

// ── subscribers (pending badge + refused review list) ─────────────────────────
const listeners = new Set<(count: number) => void>();
const refusedListeners = new Set<(entries: QueuedRequest[]) => void>();
async function notify(): Promise<void> {
  const all = await storeAll();
  const count = pendingEntries(all).length;
  for (const cb of listeners) cb(count);
  const refused = refusedEntries(all);
  for (const cb of refusedListeners) cb(refused);
}

/** Subscribe to the count of writes still waiting to sync (refused ones are not
 *  waiting). Fires immediately, and on every enqueue/flush change. */
export function subscribeOffline(cb: (count: number) => void): () => void {
  listeners.add(cb);
  void storeAll().then((q) => cb(pendingEntries(q).length));
  return () => listeners.delete(cb);
}

/** Subscribe to the writes the server REFUSED, newest first. They stay until the
 *  user dismisses them, so a refused cash delivery cannot disappear unseen. */
export function subscribeRefused(cb: (entries: QueuedRequest[]) => void): () => void {
  refusedListeners.add(cb);
  void storeAll().then((q) => cb(refusedEntries(q)));
  return () => refusedListeners.delete(cb);
}

/** The user has read a refused write and dealt with it — remove it. Only a refused
 *  entry can be dismissed; a pending one is never discarded this way. */
export async function dismissRefused(id: string): Promise<void> {
  const all = await storeAll();
  await storeReplace(all.filter((q) => !(q.id === id && q.refused)));
  void notify();
}

/** How many writes are waiting to sync. */
export async function getPendingCount(): Promise<number> {
  return pendingEntries(await storeAll()).length;
}

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `q-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Park a mutation. When a `key` is given, two behaviours are available for a write
 * whose key is already parked:
 *   - default (`replace` false): collapse — the existing entry is kept and returned,
 *     so a double-tap on a create cannot bank it twice.
 *   - `replace: true`: supersede — the stale same-key entry is evicted and this one
 *     takes its place, so the LATEST value wins. Use this for set-a-value mutations
 *     (a farm pin, an address edit) where only the final state matters.
 */
export async function queueWrite(req: {
  method: QueueMethod;
  path: string;
  body?: unknown;
  key?: string;
  replace?: boolean;
}): Promise<QueuedRequest> {
  const existing = await storeAll();
  if (req.key && !req.replace) {
    // A refused entry with the same key is history, not a pending duplicate.
    const dup = existing.find((q) => q.key === req.key && !q.refused);
    if (dup) return dup;
  }
  const entry: QueuedRequest = {
    id: newId(),
    method: req.method,
    path: req.path,
    body: req.body,
    key: req.key,
    createdAt: Date.now(),
    attempts: 0,
  };
  if (req.key && req.replace) {
    // keep-latest: drop any same-key entry, this write supersedes it
    // keep refused history; supersede only the still-pending same-key write
    await storeReplace([...existing.filter((q) => q.key !== req.key || q.refused), entry]);
  } else {
    await storeAdd(entry);
  }
  void notify();
  return entry;
}

// One replay against the live API, mapped to a status the rules understand.
// A server response (even an error) yields its status; a network failure yields
// null, which the rules read as "still offline".
export interface SendResult {
  status: number | null;
  /** The server's error text, kept on a refused entry so the user sees why. */
  message?: string;
}

async function sendOnce(entry: QueuedRequest): Promise<SendResult> {
  // No session (expired, mid re-login): hold the queue rather than replaying into
  // a 401. The next flush after sign-in picks it up.
  if (!getToken()) return { status: 401 };
  try {
    await apiFetch(entry.method, entry.path, entry.body);
    return { status: 200 };
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, message: e.message };
    return { status: null };
  }
}

export interface FlushSummary {
  flushed: number;
  /** Writes the server refused on this flush — kept for review, not deleted. */
  refused: number;
  remaining: number;
}

let flushing = false;

/**
 * Replay the queue, oldest first. Single-flight: a second call while one is in
 * progress is a no-op that reports the current remaining count. `send` is
 * injectable for tests; production uses the real API.
 */
export async function flushQueue(
  send: (entry: QueuedRequest) => Promise<SendResult | number | null> = sendOnce,
): Promise<FlushSummary> {
  const remainingNow = async () => pendingEntries(await storeAll()).length;
  if (flushing) return { flushed: 0, refused: 0, remaining: await remainingNow() };
  flushing = true;
  let flushed = 0;
  let refused = 0;
  try {
    const ordered = inReplayOrder(pendingEntries(await storeAll()));
    for (const entry of ordered) {
      const raw = await send(entry);
      const res: SendResult = raw === null || typeof raw === 'number' ? { status: raw } : raw;
      const decision = classifyReplay(res.status);
      if (shouldStopFlush(decision)) break; // offline again or no session — leave the rest parked
      const why = { status: res.status, message: res.message || '', at: Date.now() };
      const next = applyDecision(await storeAll(), entry.id, decision, why);
      await storeReplace(next);
      if (decision === 'done') flushed++;
      // A retry that ran out of attempts is refused too.
      else if (next.find((q) => q.id === entry.id)?.refused) refused++;
      void notify();
    }
  } finally {
    flushing = false;
    void notify();
  }
  return { flushed, refused, remaining: await remainingNow() };
}

/**
 * apiFetch for a mutation that should survive being offline. If the device is
 * offline, or the request fails at the network layer, the write is parked and an
 * OfflineQueuedError is thrown for the UI to surface. A real server error
 * (ApiError) is re-thrown unchanged — the caller handles it as it always did.
 * GET is never queued: it falls straight through to apiFetch.
 */
export async function apiFetchOffline<T = unknown>(
  method: QueueMethod,
  path: string,
  body?: unknown,
  opts: { key?: string; replace?: boolean } = {},
): Promise<T> {
  if (!isQueueableMethod(method)) return apiFetch<T>(method, path, body);

  const park = () => queueWrite({ method, path, body, key: opts.key, replace: opts.replace });

  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (offline) {
    throw new OfflineQueuedError(await park());
  }
  try {
    return await apiFetch<T>(method, path, body);
  } catch (e) {
    if (e instanceof ApiError) throw e; // the server answered — not an offline case
    throw new OfflineQueuedError(await park());
  }
}

/**
 * Discard every parked write, refused ones included. Called when a DIFFERENT user
 * signs in on this device: a mutation queued by one user must never replay under
 * the next user's token.
 */
export async function clearOfflineQueue(): Promise<void> {
  await storeClear();
  void notify();
}

let started = false;
/**
 * Begin auto-syncing: flush when the browser fires `online`, and once now if we
 * are already online. Idempotent, and a no-op outside a browser/webview. Call it
 * once at app startup. The Capacitor webview fires the same `online` event, so no
 * plugin wiring is needed — but a native caller can also invoke flushQueue()
 * directly from the Capacitor Network listener for a faster signal.
 */
export function startOfflineSync(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('online', () => {
    void flushQueue();
  });
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void flushQueue();
  }
}
