import { render, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { QueuedRequest } from '@marutham/lib';
import { RefusedWrites } from './RefusedWrites';
import { refusedKind } from './refusedKind';

/* AGT-03: saved work the server refused must stay on screen until the person
 * has read it — above all a cash delivery that was never recorded. */

let refusedCb: ((e: QueuedRequest[]) => void) | undefined;
const dismissRefused = vi.fn();
const saved: Record<string, unknown> = {};

vi.mock('@marutham/api-client', () => ({
  subscribeRefused: (cb: (e: QueuedRequest[]) => void) => {
    refusedCb = cb;
    return () => {};
  },
  dismissRefused: (id: string) => dismissRefused(id),
  cacheGet: (k: string) => (k in saved ? { data: saved[k], at: 1 } : null),
}));

const delivery = (over: Partial<QueuedRequest> = {}): QueuedRequest => ({
  id: 'q1',
  method: 'POST',
  path: '/orders/o1/scan',
  body: { from_stage: 6, delivery_code: '1234' },
  createdAt: Date.UTC(2026, 10, 14, 5, 0),
  attempts: 0,
  refused: { status: 409, message: 'Order is no longer at that stage', at: 2 },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  refusedCb = undefined;
  for (const k of Object.keys(saved)) delete saved[k];
});

describe('refusedKind', () => {
  it('names what the write was', () => {
    expect(refusedKind(delivery())).toBe('deliver');
    expect(refusedKind(delivery({ body: { from_stage: 6, proof_photo: 'data:' } }))).toBe(
      'deliver',
    );
    expect(refusedKind(delivery({ body: { from_stage: 1, items: [] } }))).toBe('verify');
    expect(refusedKind(delivery({ body: { from_stage: 3 } }))).toBe('scan');
    expect(refusedKind(delivery({ path: '/orders/o1/delivery-failed' }))).toBe('failed');
    expect(refusedKind(delivery({ path: '/auth/me', method: 'PATCH' }))).toBe('other');
  });
});

describe('RefusedWrites', () => {
  it('renders nothing when nothing was refused', () => {
    const { container } = render(<RefusedWrites />);
    act(() => refusedCb!([]));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a bar, and the review warns that the cash delivery was not recorded on a COD delivery', () => {
    saved['order:o1'] = {
      order: { id: 'o1', code: 'ORDPDK1', pay_method: 'Cash on Delivery', total: '240.00' },
    };
    render(<RefusedWrites />);
    act(() => refusedCb!([delivery()]));
    fireEvent.click(screen.getByRole('button', { name: /NOT accepted/ }));
    expect(screen.getByText('ORDPDK1')).toBeInTheDocument();
    expect(screen.getByText(/already been updated by someone else/)).toBeInTheDocument();
    expect(screen.getByText('Order is no longer at that stage')).toBeInTheDocument();
    expect(screen.getByText(/Cash on Delivery .*NOT recorded/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'I have dealt with this' }));
    expect(dismissRefused).toHaveBeenCalledWith('q1');
  });

  it('shows no cash warning for a prepaid delivery', () => {
    saved['order:o1'] = { order: { id: 'o1', code: 'ORDPDK1', pay_method: 'UPI' } };
    render(<RefusedWrites />);
    act(() => refusedCb!([delivery()]));
    fireEvent.click(screen.getByRole('button', { name: /NOT accepted/ }));
    expect(screen.queryByText(/Cash on Delivery/)).not.toBeInTheDocument();
  });
});
