import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { visitSlots } from '@marutham/lib';
import { VisitTime } from './VisitTime';

const setCollectionVisit = vi.hoisted(() => vi.fn());
vi.mock('@marutham/api-client', () => ({ api: { setCollectionVisit } }));
vi.mock('../../components/Toast', () => ({ useToast: () => vi.fn() }));

const slot = visitSlots(1)[2];
const order = (id: string, visit?: { from: string; to: string }) => ({
  id,
  code: id,
  status: 'Packed',
  created_at: '',
  attempts: 0,
  last_failure: null,
  collection_visit_from: visit?.from ?? null,
  collection_visit_to: visit?.to ?? null,
});

describe('VisitTime', () => {
  beforeEach(() => setCollectionVisit.mockReset().mockResolvedValue({ sellers_told: 1 }));

  it('sends the chosen window for every parcel in the village', async () => {
    const onSaved = vi.fn();
    render(<VisitTime village="Alangudi" orders={[order('a'), order('b')]} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: /Set collection time/ }));
    expect(screen.getByRole('button', { name: 'Tell the sellers' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Day'), '1');
    await userEvent.selectOptions(screen.getByLabelText('Time'), slot.from);
    await userEvent.click(screen.getByRole('button', { name: 'Tell the sellers' }));
    expect(setCollectionVisit).toHaveBeenCalledWith(['a', 'b'], slot);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('shows the time, counts parcels without one, and can take it back', async () => {
    render(
      <VisitTime village="Alangudi" orders={[order('a', slot), order('b')]} onSaved={() => {}} />,
    );
    expect(screen.getByText(/Tomorrow, 10/)).toBeInTheDocument();
    expect(screen.getByText(/missing|no time yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /can.t come/ }));
    expect(setCollectionVisit).toHaveBeenCalledWith(['a', 'b'], null);
  });
});
