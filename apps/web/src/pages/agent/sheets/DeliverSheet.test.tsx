import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OfflineQueuedError } from '@marutham/api-client';
import { DeliverSheet } from './DeliverSheet';

/* Proof-of-delivery goes through the offline write queue: a doorstep is exactly
 * where signal dies. What matters here is that the scan carries the stage the agent
 * was looking at (the server refuses a replay if the order moved on), and that being
 * offline is reported as parked rather than failed — without faking the status. */

const toast = vi.fn();
const getCurrentPosition = vi.fn();
const getOrder = vi.fn();
const savedAt: { value: number | null } = { value: null };
const deliverOffline = vi.fn();
const reportDeliveryFailedOffline = vi.fn();
const trackOrder = vi.fn();
const onChanged = vi.fn();

vi.mock('../../../components/Toast', () => ({ useToast: () => toast }));
vi.mock('../../../native/geolocation', () => ({
  getCurrentPosition: () => getCurrentPosition(),
}));
vi.mock('@marutham/api-client', async (importActual) => {
  const actual = await importActual<typeof import('@marutham/api-client')>();
  return {
    ...actual,
    api: {
      // The sheet reads through the saved-copy cache; savedAt null = live.
      getOrderCached: async (...args: unknown[]) => ({
        data: await getOrder(...args),
        savedAt: savedAt.value,
      }),
      deliverOffline: (...args: unknown[]) => deliverOffline(...args),
      reportDeliveryFailedOffline: (...args: unknown[]) => reportDeliveryFailedOffline(...args),
      trackOrder: (...args: unknown[]) => trackOrder(...args),
    },
  };
});

function orderAt(stage: number) {
  return {
    order: {
      id: 'o1',
      code: 'ORD1',
      stage,
      status: 'Out for Delivery',
      pay_method: 'UPI',
      total: 100,
      route: 'direct',
    },
    items: [{ name: 'Tomato', qty: 2, unit: 'kg' }],
  };
}

const queued = () =>
  new OfflineQueuedError({
    id: 'q1',
    method: 'POST',
    path: '/orders/o1/scan',
    createdAt: 0,
    attempts: 0,
  });

beforeEach(() => {
  vi.clearAllMocks();
  savedAt.value = null;
  getCurrentPosition.mockResolvedValue({ lat: 10.5, lng: 78.8 });
  getOrder.mockResolvedValue(orderAt(4));
  deliverOffline.mockResolvedValue({ message: 'Order advanced to: Delivered.' });
  reportDeliveryFailedOffline.mockResolvedValue({ ok: true, attempts: 1 });
  // The deliver sheet now polls /track for the agent's live route map; the map is
  // invisible without a Maps key (as in tests), but the hook still calls trackOrder.
  trackOrder.mockResolvedValue(null);
});

async function renderAndConfirm(orderId = 'o1') {
  const user = userEvent.setup();
  const view = render(
    <DeliverSheet open orderId={orderId} onClose={vi.fn()} onChanged={onChanged} />,
  );
  await user.type(await screen.findByRole('textbox', { name: /Delivery code/ }), '1234');
  await user.click(await screen.findByRole('button', { name: /Confirm Delivered/ }));
  return view;
}

describe('DeliverSheet', () => {
  it('sends the delivery scan with the stage it loaded', async () => {
    await renderAndConfirm();

    await waitFor(() => expect(deliverOffline).toHaveBeenCalled());
    // 4th arg is the delivery OTP, 5th the proof photo.
    expect(deliverOffline).toHaveBeenCalledWith(
      'o1',
      4,
      { lat: 10.5, lng: 78.8 },
      '1234',
      undefined,
    );
    expect(onChanged).toHaveBeenCalled();
  });

  it('delivers without a fix when the agent declines location', async () => {
    getCurrentPosition.mockResolvedValue(null);

    await renderAndConfirm();

    // a missing fix must never block the delivery — it just travels without coords
    await waitFor(() =>
      expect(deliverOffline).toHaveBeenCalledWith('o1', 4, undefined, '1234', undefined),
    );
  });

  it('cannot confirm with neither a code nor a proof photo', async () => {
    render(<DeliverSheet open orderId="o1" onClose={vi.fn()} onChanged={onChanged} />);

    expect(await screen.findByRole('button', { name: /Confirm Delivered/ })).toBeDisabled();
    expect(screen.getByText(/Enter the delivery code or add a proof photo/)).toBeInTheDocument();
  });

  it('offline — reports the write as parked, not failed', async () => {
    deliverOffline.mockRejectedValue(queued());

    await renderAndConfirm();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('sync'), 'ok'));
    // 'ok', not 'er': the delivery is saved, just not sent yet
    expect(onChanged).toHaveBeenCalled();
  });

  it('surfaces a real server error as an error', async () => {
    deliverOffline.mockRejectedValue(new Error('Order is already delivered.'));

    await renderAndConfirm();

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Order is already delivered.', 'er'));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('records a failed attempt with the chosen reason and loaded stage', async () => {
    const user = userEvent.setup();
    render(<DeliverSheet open orderId="o1" onClose={vi.fn()} onChanged={onChanged} />);

    // Open the couldn't-deliver branch, pick a reason, submit.
    await user.click(await screen.findByRole('button', { name: /Couldn’t deliver/ }));
    await user.selectOptions(
      await screen.findByRole('combobox', { name: /Reason/ }),
      'customer_absent',
    );
    await user.click(screen.getByRole('button', { name: /Record failed attempt/ }));

    await waitFor(() => expect(reportDeliveryFailedOffline).toHaveBeenCalled());
    expect(reportDeliveryFailedOffline).toHaveBeenCalledWith(
      'o1',
      4,
      'customer_absent',
      undefined,
      {
        lat: 10.5,
        lng: 78.8,
      },
    );
    // The delivery itself must NOT have been confirmed.
    expect(deliverOffline).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
  });

  it('cannot submit a failed attempt without a reason', async () => {
    const user = userEvent.setup();
    render(<DeliverSheet open orderId="o1" onClose={vi.fn()} onChanged={onChanged} />);

    await user.click(await screen.findByRole('button', { name: /Couldn’t deliver/ }));
    expect(screen.getByRole('button', { name: /Record failed attempt/ })).toBeDisabled();
  });

  it('re-enables the button for the next order — the sheet is never unmounted', async () => {
    // Regression: `busy` survives a close, so a second delivery found the button
    // stuck on "Confirming…" until a page reload.
    const { rerender } = await renderAndConfirm();
    await waitFor(() => expect(deliverOffline).toHaveBeenCalled());

    getOrder.mockResolvedValue(orderAt(4));
    rerender(<DeliverSheet open orderId="o2" onClose={vi.fn()} onChanged={onChanged} />);

    const button = await screen.findByRole('button', { name: /Confirm Delivered/ });
    await waitFor(() => expect(button).not.toHaveTextContent('Confirming'));
  });

  it('opens from the saved copy with no signal, says so, and still confirms by queue', async () => {
    // AGT-02: a dead zone used to leave this sheet on an error, so the agent could
    // not confirm at all. Now it shows the saved order and parks the confirmation.
    savedAt.value = Date.UTC(2026, 10, 14, 4, 30);
    deliverOffline.mockRejectedValue(queued());
    await renderAndConfirm();
    expect(screen.getByText(/No signal — showing what was saved at/)).toBeInTheDocument();
    await waitFor(() => expect(deliverOffline).toHaveBeenCalled());
    expect(deliverOffline.mock.calls[0][1]).toBe(4); // still asserts the stage it saw
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/saved on your device/), 'ok');
  });
});
