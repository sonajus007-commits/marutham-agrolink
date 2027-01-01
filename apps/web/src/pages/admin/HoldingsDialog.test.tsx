import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { ApiError } from '@marutham/api-client';
import { HoldingsDialog, holdingBlock } from './HoldingsDialog';

const payload = (can_force: boolean) => ({
  reason: 'holding',
  can_force,
  holdings: { in_hand: ['ORD1'], jobs: ['ORD2'], cod_count: 1, amount: '235.00', cod_days: 7 },
});

describe('HoldingsDialog', () => {
  it('reads only the holding answer, never another error', () => {
    expect(holdingBlock(new ApiError('x', 409, { reason: 'other' }))).toBeNull();
    expect(holdingBlock(new Error('x'))).toBeNull();
    expect(holdingBlock(new ApiError('x', 409, payload(true)))?.canForce).toBe(true);
  });

  it('lists what they hold, and offers to go ahead only when allowed', async () => {
    const onConfirm = vi.fn();
    const props = {
      name: 'Ravi',
      confirmLabel: 'Block anyway',
      busy: false,
      onConfirm,
      onClose: () => {},
    };
    const { rerender } = render(
      <HoldingsDialog block={holdingBlock(new ApiError('x', 409, payload(true)))} {...props} />,
    );
    expect(screen.getByText('ORD1')).toBeInTheDocument();
    expect(screen.getByText(/235/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Block anyway' }));
    expect(onConfirm).toHaveBeenCalled();

    rerender(
      <HoldingsDialog block={holdingBlock(new ApiError('x', 409, payload(false)))} {...props} />,
    );
    expect(screen.queryByRole('button', { name: 'Block anyway' })).not.toBeInTheDocument();
  });
});
