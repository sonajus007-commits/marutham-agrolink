import type { QueuedRequest } from '@marutham/lib';

export type Kind = 'deliver' | 'verify' | 'failed' | 'scan' | 'other';

/** What the write was, read from its path and body. */
export function refusedKind(e: QueuedRequest): Kind {
  const body = (e.body ?? {}) as Record<string, unknown>;
  if (/\/delivery-failed$/.test(e.path)) return 'failed';
  if (/\/scan$/.test(e.path)) {
    if (Array.isArray(body.items)) return 'verify';
    if (body.delivery_code || body.proof_photo) return 'deliver';
    return 'scan';
  }
  return 'other';
}
