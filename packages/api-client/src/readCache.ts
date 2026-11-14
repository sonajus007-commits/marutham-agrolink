/* Last-known-good copies of the reads a field agent needs with no signal.
 *
 * The write queue (offlineSync) lets an agent CONFIRM work offline, but that is
 * no use if the screen that holds the button never opens: the work queue, and the
 * order detail behind Verify and Deliver, are all reads. This keeps the last
 * successful answer of each such read so the app can show it, clearly labelled as
 * saved, when the network is gone.
 *
 * Rules:
 *   - Only a failure to GET an answer falls back to the cache: no network, a read
 *     timeout (408 on one bar of signal) or a server outage (5xx). A real 4xx
 *     answer (403, 404) is the truth and is re-thrown: a parcel taken off this
 *     agent must not keep showing from a stale copy while online.
 *   - Entries belong to one user. `claimReadCache(userId)` wipes another user's
 *     copies, and `clearReadCache()` runs on sign-out, because these hold customer
 *     names, phones and addresses.
 *   - localStorage, not IndexedDB: the payloads are small JSON, and a synchronous
 *     read lets the first render show the saved queue with no flash of "offline".
 *     Every access is guarded; blocked storage simply means no cache. */
import { ApiError } from './client';

const PREFIX = 'ma_rc:';
const OWNER_KEY = 'ma_rc_owner';
/** Keep at most this many cached reads; the oldest are evicted first. */
const MAX_ENTRIES = 80;

interface Stored<T> {
  at: number;
  data: T;
}

export interface CachedRead<T> {
  data: T;
  /** null when the data is live; otherwise when the saved copy was taken (ms). */
  savedAt: number | null;
}

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function cacheKeys(ls: Storage): string[] {
  const out: string[] = [];
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (k && k.startsWith(PREFIX)) out.push(k);
  }
  return out;
}

/** Save a read. Best-effort: a full or blocked storage just skips the save. */
export function cachePut<T>(key: string, data: T): void {
  const ls = storage();
  if (!ls) return;
  const value = JSON.stringify({ at: Date.now(), data } satisfies Stored<T>);
  try {
    ls.setItem(PREFIX + key, value);
  } catch {
    // Quota: evict the oldest half and try once more.
    try {
      evictOldest(ls, Math.ceil(cacheKeys(ls).length / 2));
      ls.setItem(PREFIX + key, value);
    } catch {
      return;
    }
  }
  const keys = cacheKeys(ls);
  if (keys.length > MAX_ENTRIES) evictOldest(ls, keys.length - MAX_ENTRIES);
}

/** Read a saved copy, or null. */
export function cacheGet<T>(key: string): { data: T; at: number } | null {
  const ls = storage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(PREFIX + key);
    if (!raw) return null;
    const v = JSON.parse(raw) as Stored<T>;
    return typeof v?.at === 'number' ? { data: v.data, at: v.at } : null;
  } catch {
    return null;
  }
}

function evictOldest(ls: Storage, n: number): void {
  const aged = cacheKeys(ls)
    .map((k) => {
      try {
        return { k, at: (JSON.parse(ls.getItem(k) || '{}') as Stored<unknown>).at || 0 };
      } catch {
        return { k, at: 0 };
      }
    })
    .sort((a, b) => a.at - b.at);
  for (const { k } of aged.slice(0, n)) ls.removeItem(k);
}

/** True for a failure that says nothing about the data: no answer at all. */
function isUnreachable(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true; // network error
  return e.status === 408 || e.status >= 500;
}

/**
 * Run a read; on success save it, on an unreachable failure return the saved copy.
 * A 4xx is re-thrown unchanged, and so is any failure with nothing saved.
 */
export async function readThrough<T>(key: string, fetch: () => Promise<T>): Promise<CachedRead<T>> {
  try {
    const data = await fetch();
    cachePut(key, data);
    return { data, savedAt: null };
  } catch (e) {
    if (!isUnreachable(e)) throw e;
    const saved = cacheGet<T>(key);
    if (saved) return { data: saved.data, savedAt: saved.at };
    throw e;
  }
}

/** Remove every cached read (sign-out). */
export function clearReadCache(): void {
  const ls = storage();
  if (!ls) return;
  try {
    for (const k of cacheKeys(ls)) ls.removeItem(k);
    ls.removeItem(OWNER_KEY);
  } catch {
    /* best-effort */
  }
}

/** Bind the cache to the signed-in user, wiping another user's copies first. */
export function claimReadCache(userId: string): void {
  const ls = storage();
  if (!ls) return;
  try {
    const owner = ls.getItem(OWNER_KEY);
    if (owner && owner !== userId) clearReadCache();
    ls.setItem(OWNER_KEY, userId);
  } catch {
    /* best-effort */
  }
}
