import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  COLLECTION_FAILURE_REASONS,
  OfflineQueuedError,
  type CollectionFailureReason,
} from '@marutham/api-client';
import { useToast } from '../../../components/Toast';
import { getCurrentPosition } from '../../../native/geolocation';

const LABELS: Record<CollectionFailureReason, string> = {
  seller_absent: 'Seller not there',
  not_packed: 'Parcel not packed yet',
  other: 'Other',
};

/* The visit came to nothing: record why. The parcel stays in the list for the next visit. */
export function NotReadyForm({
  orderId,
  stage,
  attempts,
  onDone,
}: {
  orderId: string;
  stage: number | undefined;
  /** Visits already recorded. */
  attempts: number;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<CollectionFailureReason | ''>('');
  const [note, setNote] = useState('');

  async function send() {
    if (!reason || typeof stage !== 'number') return;
    setBusy(true);
    try {
      const coords = (await getCurrentPosition().catch(() => null)) ?? undefined;
      await api.reportCollectionFailedOffline(orderId, stage, attempts, {
        reason,
        note: note.trim() || undefined,
        coords,
      });
      toast(t('agent.notReady.done', 'Visit recorded. The seller has been told.'), 'ok');
      onDone();
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast(
          t('agent.queued', 'No signal — saved on your device. It will sync automatically.'),
          'ok',
        );
        onDone();
        return;
      }
      toast(
        e instanceof Error ? e.message : t('agent.notReady.failed', 'Could not record the visit'),
        'er',
      );
      setBusy(false);
    }
  }

  return (
    <div className="a-card">
      {attempts > 0 ? (
        <div className="verify-gate" style={{ marginBottom: 8 }}>
          ⚠{' '}
          {t('agent.notReady.visits', {
            count: attempts,
            defaultValue: 'Not collected on {{count}} visit(s).',
          })}
        </div>
      ) : null}
      {open ? (
        <div style={{ display: 'grid', gap: 8 }}>
          <select
            className="a-select"
            value={reason}
            aria-label={t('agent.notReady.reason', 'Why could you not collect it?')}
            onChange={(e) => setReason(e.target.value as CollectionFailureReason | '')}
          >
            <option value="">{t('agent.reject.pick', 'Choose a reason')}</option>
            {COLLECTION_FAILURE_REASONS.map((code) => (
              <option key={code} value={code}>
                {t(`agent.notReady.${code}`, LABELS[code])}
              </option>
            ))}
          </select>
          <input
            className="a-input"
            type="text"
            value={note}
            maxLength={200}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('agent.held.note', 'More detail (optional)')}
            aria-label={t('agent.held.note', 'More detail (optional)')}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="delv-card__btn"
              disabled={busy || !reason}
              onClick={() => void send()}
            >
              {busy ? '⏳…' : t('agent.notReady.confirm', 'Record visit')}
            </button>
            <button
              type="button"
              className="delv-card__btn delv-card__btn--ghost"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t('common.cancel', 'Cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="delv-card__btn delv-card__btn--ghost"
          onClick={() => setOpen(true)}
        >
          🚪 {t('agent.notReady.cta', 'Seller not ready')}
        </button>
      )}
    </div>
  );
}
