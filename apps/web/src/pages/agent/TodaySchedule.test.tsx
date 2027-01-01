import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { TodaySchedule } from './TodaySchedule';

const order = (id: string, status: string) => ({
  id,
  code: id.toUpperCase(),
  status,
  created_at: '2026-12-30T01:00:00Z',
  attempts: 0,
  last_failure: null,
});

vi.mock('../../components/Toast', () => ({ useToast: () => vi.fn() }));

describe('TodaySchedule', () => {
  it('opens Verify for a packed parcel, and only says so for one being packed', async () => {
    const onVerify = vi.fn();
    render(
      <TodaySchedule
        onVerify={onVerify}
        onChanged={() => {}}
        schedule={{
          ready: 1,
          coming: 1,
          stops: [
            {
              village: 'Alangudi',
              name: 'Ravi',
              contact: null,
              items: 2,
              ready: 1,
              orders: [order('a', 'Packed'), order('b', 'Order Accepted')],
            },
          ],
        }}
      />,
    );
    expect(screen.getByText('Ravi')).toBeInTheDocument();
    expect(screen.getByText('Still being packed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Verify A' }));
    expect(onVerify).toHaveBeenCalledWith('a');
  });

  it('tells a failed load apart from an empty list', () => {
    const { rerender } = render(
      <TodaySchedule schedule={null} onVerify={() => {}} onChanged={() => {}} />,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    rerender(
      <TodaySchedule
        schedule={{ ready: 0, coming: 0, stops: [] }}
        onVerify={() => {}}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText('Nothing to collect right now.')).toBeInTheDocument();
  });
});
