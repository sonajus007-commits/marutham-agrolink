import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RegistrationDetailSheet } from './RegistrationDetailSheet';

/* SEL-05: approving a seller nobody collects from must be a deliberate choice. */

const getRegistration = vi.fn();
const approveRegistration = vi.fn();

vi.mock('../../components/Toast', () => ({ useToast: () => vi.fn() }));
vi.mock('@marutham/api-client', async (orig) => {
  const actual = await orig<typeof import('@marutham/api-client')>();
  return {
    ...actual,
    api: {
      getRegistration: (...a: unknown[]) => getRegistration(...a),
      approveRegistration: (...a: unknown[]) => approveRegistration(...a),
    },
  };
});

const reg = (coverage: unknown) => ({
  registration: {
    id: 's1',
    login_id: 'TNF1',
    fname: 'Ravi',
    phone: '9000000000',
    district: 'Pudukkottai',
    approval_status: 'pending_review',
    coverage,
  },
});
const show = () =>
  render(<RegistrationDetailSheet regId="s1" open onClose={vi.fn()} onChanged={vi.fn()} />);

beforeEach(() => {
  vi.clearAllMocks();
  approveRegistration.mockResolvedValue({ message: 'ok' });
});

describe('RegistrationDetailSheet coverage', () => {
  it('approves a covered seller in one tap and names the VCO', async () => {
    getRegistration.mockResolvedValue(
      reg({
        served: true,
        vcos: [{ id: 'v1', name: 'Mani K', via: 'hub' }],
        hub: { id: 'h1', name: 'Alangudi Hub' },
        district_vcos: 3,
      }),
    );
    show();
    expect(await screen.findByText(/Mani K/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approveRegistration).toHaveBeenCalledWith('s1'));
  });

  it('warns about an uncovered seller and approves only after confirming', async () => {
    getRegistration.mockResolvedValue(
      reg({ served: false, vcos: [], hub: null, district_vcos: 8 }),
    );
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Pudukkottai has 8 active VCO(s)');
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approveRegistration).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve anyway' }));
    await waitFor(() => expect(approveRegistration).toHaveBeenCalledWith('s1'));
  });

  it('does not pass off a failed check as covered', async () => {
    getRegistration.mockResolvedValue(reg(null));
    show();
    expect(await screen.findByText(/Could not check which VCO/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approveRegistration).not.toHaveBeenCalled();
  });
});
