import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  allowLocation,
  canShareInBackground,
  saveChoice,
  savedChoice,
  startSharing,
  stopSharing,
} from '../../native/backgroundLocation';

/* Asks a delivering agent whether to keep sharing their location with the app hidden, and
 * runs it (AGT-08). Render only while they carry a parcel: leaving the page stops it. In a
 * browser it shows nothing, because only the app can do this. */
export function LocationSharing({
  userId,
  onRunning,
}: {
  userId: string;
  /** The phone's service has taken over (true), or the page must send positions itself. */
  onRunning: (running: boolean) => void;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState(() => savedChoice(userId));
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);

  const title = t('agent.share.notifTitle', 'Sharing your location');
  const text = t('agent.share.notifText', 'Until your deliveries are done. Tap to open the app.');

  useEffect(() => {
    if (choice !== 'yes' || !canShareInBackground()) return;
    let active = true;
    const start = async () => {
      // Android only allows it to start with the app on screen, so a start that could not
      // happen is tried again when the agent comes back.
      if (document.hidden) return;
      const ok = await startSharing(title, text);
      if (!active) {
        if (ok) void stopSharing();
        return;
      }
      setRunning(ok);
      onRunning(ok);
    };
    void start();
    document.addEventListener('visibilitychange', start);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', start);
      void stopSharing();
      setRunning(false);
      onRunning(false);
    };
  }, [choice, title, text, onRunning]);

  if (!canShareInBackground()) return null;

  async function choose(next: 'yes' | 'no') {
    setBusy(true);
    try {
      if (next === 'yes' && !(await allowLocation())) return;
      saveChoice(userId, next);
      setChoice(next);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="fd-card visit-time" aria-label={t('agent.share.title', 'Location sharing')}>
      <h3>📍 {t('agent.share.title', 'Location sharing')}</h3>
      <div>
        {choice === 'yes'
          ? running
            ? t('agent.share.on', 'On, also while you use Google Maps. Stops after your delivery.')
            : t('agent.share.failed', 'Could not start. Check that location is on for this phone.')
          : t(
              'agent.share.ask',
              'Keep sharing your location while you use Google Maps or lock the phone? The customer can see you coming. It stops when your deliveries are done.',
            )}
      </div>
      <div className="visit-time__row">
        {choice === 'yes' ? (
          <button type="button" disabled={busy} onClick={() => void choose('no')}>
            {t('agent.share.turnOff', 'Turn off')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="a-btn-save"
              disabled={busy}
              onClick={() => void choose('yes')}
            >
              {t('agent.share.allow', 'Keep sharing')}
            </button>
            {choice === null ? (
              <button type="button" disabled={busy} onClick={() => void choose('no')}>
                {t('agent.share.notNow', 'No, only in the app')}
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
