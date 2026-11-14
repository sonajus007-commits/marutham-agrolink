/* The saved-copy fallback behind the field screens (AGT-02). */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  readThrough,
  cacheGet,
  cachePut,
  clearReadCache,
  claimReadCache,
  ApiError,
} from '@marutham/api-client';

beforeEach(() => {
  clearReadCache();
  localStorage.clear();
});

describe('readThrough', () => {
  it('returns live data and saves it', async () => {
    const res = await readThrough('orders', async () => ({ n: 1 }));
    expect(res).toEqual({ data: { n: 1 }, savedAt: null });
    expect(cacheGet('orders')?.data).toEqual({ n: 1 });
  });

  it('falls back to the saved copy on a network failure, with its age', async () => {
    await readThrough('orders', async () => ({ n: 1 }));
    const res = await readThrough('orders', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(res.data).toEqual({ n: 1 });
    expect(typeof res.savedAt).toBe('number');
  });

  it('falls back on a read timeout (408) and a server outage (5xx)', async () => {
    cachePut('x', 'saved');
    for (const status of [408, 502]) {
      const res = await readThrough('x', async () => {
        throw new ApiError('nope', status);
      });
      expect(res.data).toBe('saved');
    }
  });

  it('re-throws a real 4xx answer: a parcel taken away must not show from a stale copy', async () => {
    cachePut('order:o1', { order: { id: 'o1' } });
    await expect(
      readThrough('order:o1', async () => {
        throw new ApiError('Forbidden', 403);
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('re-throws a network failure when nothing was saved', async () => {
    await expect(
      readThrough('never', async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

describe('ownership', () => {
  it("wipes another user's saved copies (they hold customer phones and addresses)", () => {
    claimReadCache('u1');
    cachePut('orders', { mine: true });
    claimReadCache('u1');
    expect(cacheGet('orders')).not.toBeNull(); // same person: kept
    claimReadCache('u2');
    expect(cacheGet('orders')).toBeNull();
  });

  it('clearReadCache removes every saved copy and leaves other storage alone', () => {
    localStorage.setItem('ma_token', 't');
    cachePut('a', 1);
    cachePut('b', 2);
    clearReadCache();
    expect(cacheGet('a')).toBeNull();
    expect(cacheGet('b')).toBeNull();
    expect(localStorage.getItem('ma_token')).toBe('t');
  });
});
