/* Location while the app is hidden, for an agent carrying a parcel (AGT-08). The work is
 * done by DeliveryLocationService in the Android project; a browser cannot do this. It runs
 * only after the agent agrees, and shows a notification the whole time. */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { apiUrl, getToken } from '@marutham/api-client';
import { isDeniedState, reportPermissionDenied } from './permissions';

const DeliveryLocation = registerPlugin<{
  start(o: { url: string; token: string; title: string; text: string }): Promise<void>;
  stop(): Promise<void>;
}>('DeliveryLocation');

/** False in a browser, and in an app build from before the service was added. */
export const canShareInBackground = (): boolean =>
  Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('DeliveryLocation');

/** Ask for location if it was never asked. False = not allowed (and the user is told). */
export async function allowLocation(): Promise<boolean> {
  try {
    const now = await Geolocation.checkPermissions();
    const ok = (p: typeof now) => p.location === 'granted' || p.coarseLocation === 'granted';
    if (ok(now)) return true;
    const asked = await Geolocation.requestPermissions();
    if (ok(asked)) return true;
    if (isDeniedState(asked.location)) reportPermissionDenied('location');
  } catch {
    /* location is switched off on the phone */
  }
  return false;
}

/** True once the service is running. Never throws. */
export async function startSharing(title: string, text: string): Promise<boolean> {
  const url = apiUrl('/auth/location');
  const token = getToken();
  if (!canShareInBackground() || !token || !/^https?:/.test(url)) return false;
  try {
    await DeliveryLocation.start({ url, token, title, text });
    return true;
  } catch {
    return false;
  }
}

export async function stopSharing(): Promise<void> {
  if (!canShareInBackground()) return;
  try {
    await DeliveryLocation.stop();
  } catch {
    /* already stopped */
  }
}

/* The agent's answer, per person: phones are shared. */
const key = (userId: string) => `ma_bg_location:${userId}`;
export function savedChoice(userId: string): 'yes' | 'no' | null {
  try {
    const v = localStorage.getItem(key(userId));
    return v === 'yes' || v === 'no' ? v : null;
  } catch {
    return null;
  }
}
export function saveChoice(userId: string, choice: 'yes' | 'no'): void {
  try {
    localStorage.setItem(key(userId), choice);
  } catch {
    /* storage blocked — asked again next time */
  }
}
