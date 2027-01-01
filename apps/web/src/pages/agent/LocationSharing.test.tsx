import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocationSharing } from './LocationSharing';

const native = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  platform: 'android',
  permission: 'granted',
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isPluginAvailable: () => true,
    isNativePlatform: () => true,
  },
  registerPlugin: () => ({ start: native.start, stop: native.stop }),
}));
vi.mock('@capacitor/geolocation', () => ({
  Geolocation: {
    checkPermissions: async () => ({ location: native.permission }),
    requestPermissions: async () => ({ location: native.permission }),
  },
}));
vi.mock('@marutham/api-client', () => ({
  apiUrl: (p: string) => `https://x.test/api${p}`,
  getToken: () => 'tok',
}));

describe('LocationSharing', () => {
  beforeEach(() => {
    localStorage.clear();
    native.start.mockReset().mockResolvedValue({});
    native.stop.mockReset().mockResolvedValue(undefined);
    native.platform = 'android';
    native.permission = 'granted';
  });

  it('shares nothing until the agent agrees, and stops when the job ends', async () => {
    const onRunning = vi.fn();
    const { unmount } = render(<LocationSharing userId="a" onRunning={onRunning} />);
    expect(native.start).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Keep sharing' }));
    await waitFor(() => expect(onRunning).toHaveBeenLastCalledWith(true));
    expect(native.start.mock.calls[0][0]).toMatchObject({
      url: 'https://x.test/api/auth/location',
      token: 'tok',
    });
    unmount();
    expect(native.stop).toHaveBeenCalled();
    expect(onRunning).toHaveBeenLastCalledWith(false);
  });

  it('remembers a no for that person only', async () => {
    const { unmount } = render(<LocationSharing userId="a" onRunning={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'No, only in the app' }));
    unmount();
    render(<LocationSharing userId="a" onRunning={() => {}} />);
    expect(screen.queryByRole('button', { name: 'No, only in the app' })).not.toBeInTheDocument();
    expect(native.start).not.toHaveBeenCalled();
    render(<LocationSharing userId="b" onRunning={() => {}} />);
    expect(screen.getByRole('button', { name: 'No, only in the app' })).toBeInTheDocument();
  });

  it('is not counted as agreed when the phone refuses location', async () => {
    native.permission = 'denied';
    render(<LocationSharing userId="a" onRunning={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Keep sharing' }));
    expect(native.start).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('shows nothing in a browser', () => {
    native.platform = 'web';
    const { container } = render(<LocationSharing userId="a" onRunning={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
