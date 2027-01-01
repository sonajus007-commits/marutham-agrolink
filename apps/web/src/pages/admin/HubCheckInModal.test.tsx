import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order } from '@marutham/lib';
import { HubCheckInModal } from './HubCheckInModal';

const checkInAtHub = vi.fn();
vi.mock('@marutham/api-client', () => ({
  api: {
    getOrder: () =>
      Promise.resolve({
        order: {},
        items: [{ verified_qty: 2 }, { verified_qty: null }, { verified_qty: '0' }],
      }),
    checkInAtHub: (...a: unknown[]) => checkInAtHub(...a),
  },
}));
vi.mock('../../components/Toast', () => ({ useToast: () => vi.fn() }));
vi.mock('../../native/geolocation', () => ({
  getCurrentPosition: () => Promise.resolve({ lat: 10, lng: 78 }),
}));
vi.mock('../../components/PhotoCapture', () => ({
  PhotoCapture: ({ onChange }: { onChange: (v: string) => void }) => (
    <button onClick={() => onChange('data:image/jpeg;base64,AA')}>mock photo</button>
  ),
}));

const order = { id: 'o1', code: 'ORD1', stage: 5 } as Order;
const receive = () => screen.getByRole('button', { name: 'Receive parcel' });

describe('HubCheckInModal', () => {
  beforeEach(() => checkInAtHub.mockReset().mockResolvedValue({}));

  it('needs a condition, then receives a good parcel without a photo', async () => {
    const onDone = vi.fn();
    render(<HubCheckInModal order={order} onClose={() => {}} onDone={onDone} />);
    expect(await screen.findByText('Expected: 2')).toBeInTheDocument();
    expect(receive()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Good' }));
    await userEvent.click(receive());
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(checkInAtHub).toHaveBeenCalledWith('o1', 5, {
      items: 2,
      condition: 'good',
      note: undefined,
      photo: undefined,
      coords: { lat: 10, lng: 78 },
    });
  });

  it('asks for a photo when an item is missing', async () => {
    render(<HubCheckInModal order={order} onClose={() => {}} onDone={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Good' }));
    await userEvent.click(screen.getByRole('button', { name: 'One fewer' }));
    expect(receive()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'mock photo' }));
    expect(receive()).toBeEnabled();
  });
});
