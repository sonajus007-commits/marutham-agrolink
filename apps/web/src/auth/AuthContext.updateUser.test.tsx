import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { setSession, type User } from '@marutham/api-client';
import { AuthProvider, useAuth } from './AuthContext';

const user = { id: 'u1', name: 'Murugan', role: 'farmer' } as unknown as User;

/* What FarmerPage does: re-read the account on mount and store the answer. */
function RereadsAccount({ read }: { read: () => User }) {
  const { user: current, updateUser } = useAuth();
  useEffect(() => {
    // Bounded so a regression fails the assertion instead of hanging the run.
    if (vi.mocked(read).mock.calls.length < 5) updateUser(read());
  }, [read, updateUser]);
  return <p>{String(current?.name ?? '')}</p>;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('AuthProvider', () => {
  it('keeps updateUser stable, so re-reading the account on mount runs once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    setSession('token', user);
    const read = vi.fn(() => ({ ...user, name: 'Murugan S' }) as User);

    render(
      <AuthProvider>
        <RereadsAccount read={read} />
      </AuthProvider>,
    );

    expect(await screen.findByText('Murugan S')).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
