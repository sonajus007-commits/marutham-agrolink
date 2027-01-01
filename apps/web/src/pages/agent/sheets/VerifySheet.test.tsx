import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { VerifySheet } from './VerifySheet';

/* What the VCO can settle at the farm gate: every line is ticked, retyped or refused before
 * the parcel moves (VCO-05), and refusing or finding nobody there has its own way out (VCO-03). */

const toast = vi.fn();
const verify = vi.fn();
const notReady = vi.fn();
const onChanged = vi.fn();

vi.mock('../../../components/Toast', () => ({ useToast: () => toast }));
vi.mock('../../../auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'v1', role: 'admin', admin_role: 'VCO' } }),
}));
vi.mock('../../../native/geolocation', () => ({ getCurrentPosition: async () => null }));
vi.mock('../../../components/PhotoCapture', () => ({
  PhotoCapture: ({ onChange }: { onChange: (v: string) => void }) => (
    <button onClick={() => onChange('data:image/jpeg;base64,AA')}>mock photo</button>
  ),
}));
vi.mock('@marutham/api-client', async (orig) => {
  const actual = await orig<typeof import('@marutham/api-client')>();
  return {
    ...actual,
    readThrough: async (_k: string, f: () => Promise<unknown>) => ({
      data: await f(),
      savedAt: null,
    }),
    api: {
      getOrderCached: async () => ({
        savedAt: null,
        data: {
          order: { id: 'o1', code: 'ORD1', stage: 3, status: 'Packed', collection_attempts: 0 },
          items: [
            { id: 'i1', name: 'Carrot', qty: 2, unit: 'kg' },
            { id: 'i2', name: 'Potato', qty: 1, unit: 'kg' },
          ],
        },
      }),
      getEligibleAgents: async () => ({ matched: [], all: [] }),
      getDeliveryHubs: async () => ({ hubs: [], suggested_hub_id: null }),
      verifyOrderOffline: (...a: unknown[]) => verify(...a),
      reportCollectionFailedOffline: (...a: unknown[]) => notReady(...a),
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockResolvedValue({});
  notReady.mockResolvedValue({ ok: true, attempts: 1 });
});

async function open() {
  render(<VerifySheet open orderId="o1" onClose={() => {}} onChanged={onChanged} />);
  await screen.findByText('Carrot');
  return userEvent.setup({ delay: null });
}
const verifyBtn = () => screen.getByRole('button', { name: /Verify & Assign/ });

describe('VerifySheet', () => {
  it('stays closed until every line is ticked or given a weight', async () => {
    const user = await open();
    expect(verifyBtn()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Weighed · Carrot' }));
    expect(verifyBtn()).toBeDisabled();
    const box = screen.getByLabelText('Verified quantity · Potato');
    await user.clear(box);
    await user.type(box, '0.8');
    await user.click(verifyBtn());
    await waitFor(() => expect(verify).toHaveBeenCalled());
    expect(verify.mock.calls[0][2].items).toEqual([
      { id: 'i1', verified_qty: 2 },
      { id: 'i2', verified_qty: 0.8 },
    ]);
  });

  it('refuses one line with a reason and sends the rest', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Weighed · Potato' }));
    await user.click(screen.getByRole('button', { name: 'Reject · Carrot' }));
    expect(verifyBtn()).toBeDisabled();
    await user.selectOptions(screen.getByLabelText(/Why are you rejecting/), 'spoiled');
    await user.click(verifyBtn());
    await waitFor(() => expect(verify).toHaveBeenCalled());
    expect(verify.mock.calls[0][2].items).toEqual([
      { id: 'i1', reject_reason: 'spoiled' },
      { id: 'i2', verified_qty: 1 },
    ]);
  });

  it('says the order will be cancelled when every line is refused', async () => {
    const user = await open();
    for (const name of ['Carrot', 'Potato']) {
      await user.click(screen.getByRole('button', { name: `Reject · ${name}` }));
      await user.selectOptions(
        screen.getByLabelText(`Why are you rejecting it? · ${name}`),
        'poor_quality',
      );
    }
    const cta = screen.getByRole('button', { name: /Reject and cancel order/ });
    expect(screen.getByText(/Add a photo before rejecting/)).toBeInTheDocument();
    expect(cta).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'mock photo' }));
    expect(screen.getByText(/This cancels the order/)).toBeInTheDocument();
    expect(screen.queryByText('Delivery route')).not.toBeInTheDocument();
    await user.click(cta);
    await waitFor(() => expect(verify).toHaveBeenCalled());
  });

  it('records a visit where the seller was not ready', async () => {
    const user = await open();
    await user.click(screen.getByRole('button', { name: /Seller not ready/ }));
    await user.selectOptions(screen.getByLabelText(/Why could you not collect/), 'not_packed');
    await user.click(screen.getByRole('button', { name: 'Record visit' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(notReady.mock.calls[0].slice(0, 3)).toEqual(['o1', 3, 0]);
    expect(notReady.mock.calls[0][3].reason).toBe('not_packed');
    expect(verify).not.toHaveBeenCalled();
  });
});
