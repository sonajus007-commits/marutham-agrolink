import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@marutham/api-client';
import { ToastProvider } from '../../components/Toast';
import { HeldJobBar } from './HeldJobBar';

beforeEach(() => vi.restoreAllMocks());

describe('HeldJobBar', () => {
  it('needs a reason, sends it, and never opens the order card behind it', async () => {
    const release = vi.spyOn(api, 'releaseJob').mockResolvedValue({});
    const changed = vi.fn();
    const openCard = vi.fn();
    render(
      <ToastProvider>
        <div onClick={openCard}>
          <HeldJobBar
            orderId="o1"
            job={{ leg: 'agent', pickupBy: null, late: false }}
            onChanged={changed}
          />
        </div>
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: /Hand back/ }));
    const confirm = screen.getByRole('button', { name: /Confirm hand back/ });
    expect(confirm).toBeDisabled();
    await userEvent.selectOptions(screen.getByRole('combobox'), 'vehicle_problem');
    await userEvent.click(confirm);
    expect(release).toHaveBeenCalledWith('o1', 'vehicle_problem', undefined);
    expect(changed).toHaveBeenCalled();
    expect(openCard).not.toHaveBeenCalled();
  });

  it('says when the pickup is late', () => {
    render(
      <ToastProvider>
        <HeldJobBar
          orderId="o1"
          job={{ leg: 'agent', pickupBy: '2026-01-01T00:00:00Z', late: true }}
          onChanged={() => {}}
        />
      </ToastProvider>,
    );
    expect(screen.getByText(/Pickup is late/)).toBeInTheDocument();
  });
});
