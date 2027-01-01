import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '@marutham/api-client';
import type { HeldJob } from '@marutham/lib';
import { useToast } from '../../components/Toast';

/* Codes the server accepts (RELEASE_REASONS in backend utils/agentAssignment). */
const REASONS: [code: string, label: string][] = [
  ['vehicle_problem', 'Vehicle problem'],
  ['too_far', 'Too far'],
  ['unwell', 'Not well'],
  ['running_late', 'Running late on other jobs'],
  ['other', 'Other'],
];

/* On a job this agent accepted and has not collected: when to collect it by, and a way to
 * give it back. The whole order card is a button, so nothing here may bubble up to it. */
export function HeldJobBar({
  orderId,
  job,
  onChanged,
}: {
  orderId: string;
  job: HeldJob;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');

  async function release() {
    setBusy(true);
    try {
      await api.releaseJob(orderId, reason, note.trim() || undefined);
      toast(t('agent.held.done', 'Job handed back.'), 'ok');
      setOpen(false);
    } catch (e) {
      toast(
        e instanceof Error ? e.message : t('agent.held.failed', 'Could not hand the job back'),
        'er',
      );
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  const time = job.pickupBy
    ? new Date(job.pickupBy).toLocaleTimeString(i18n.language === 'ta' ? 'ta-IN' : 'en-IN', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      })
    : null;

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      style={{ marginTop: 8 }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {job.late ? (
        <div className="delv-card__assign delv-card__assign--none">
          ⚠ {t('agent.held.late', 'Pickup is late. Collect it now, or hand it back.')}
        </div>
      ) : time ? (
        <div className="delv-card__assign delv-card__assign--pending">
          ⏱ {t('agent.held.pickupBy', 'Collect by {{time}}', { time })}
        </div>
      ) : null}
      {open ? (
        <div style={{ marginTop: 8, display: 'grid', gap: 8 }}>
          <select
            className="a-select"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            aria-label={t('agent.held.reason', 'Why can’t you collect it?')}
          >
            <option value="">{t('agent.held.pick', 'Choose a reason')}</option>
            {REASONS.map(([code, label]) => (
              <option key={code} value={code}>
                {t(`agent.held.${code}`, label)}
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
              onClick={() => void release()}
            >
              {busy ? '⏳…' : t('agent.held.confirm', 'Confirm hand back')}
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
          style={{ marginTop: 6 }}
          onClick={() => setOpen(true)}
        >
          ↩ {t('agent.held.cta', 'Hand back')}
        </button>
      )}
    </div>
  );
}
