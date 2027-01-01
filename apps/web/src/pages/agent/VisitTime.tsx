import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type CollectionStop } from '@marutham/api-client';
import { collectionVisit, visitSlots } from '@marutham/lib';
import { useToast } from '../../components/Toast';
import { useVisitLabel } from '../../components/visitTime';

/* One village on the VCO's round: when they will come, and the form to say so (SEL-20).
 * The time goes to every seller there with an accepted or packed order. */
export function VisitTime({
  village,
  orders,
  onSaved,
}: {
  village: string;
  orders: CollectionStop['orders'];
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const label = useVisitLabel();
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(0);
  const [slot, setSlot] = useState('');
  const [busy, setBusy] = useState(false);

  const visits = orders.map((o) => collectionVisit(o));
  const live = visits.filter((v) => v && !v.passed);
  const times = [...new Set(live.map((v) => label(v!.from, v!.to)))];
  const missing = orders.length - live.length;
  const passed = visits.some((v) => v?.passed);
  const slots = visitSlots(day);

  function start() {
    setDay(visitSlots(0).length ? 0 : 1);
    setSlot('');
    setOpen(true);
  }

  async function save(window: { from: string; to: string } | null) {
    setBusy(true);
    try {
      const r = await api.setCollectionVisit(
        orders.map((o) => o.id),
        window,
      );
      toast(
        r.sellers_told
          ? t('agent.visitTime.told', { count: r.sellers_told })
          : t('agent.visitTime.saved', 'Saved.'),
        'ok',
      );
      setOpen(false);
      onSaved();
    } catch (e) {
      toast(
        e instanceof Error ? e.message : t('agent.visitTime.failed', 'Could not save the time.'),
        'er',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="visit-time">
      {times.length ? <div className="visit-time__set">🕑 {times.join(' · ')}</div> : null}
      {passed ? (
        <div className="visit-time__warn">
          ⚠ {t('agent.visitTime.passed', 'The time you gave has passed. Set a new one.')}
        </div>
      ) : live.length && missing ? (
        <div className="visit-time__warn">⚠ {t('agent.visitTime.missing', { count: missing })}</div>
      ) : null}

      {open ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const s = slots.find((x) => x.from === slot);
            if (s) void save(s);
          }}
        >
          <select
            className="a-select"
            aria-label={t('agent.visitTime.day', 'Day')}
            value={day}
            onChange={(e) => {
              setDay(Number(e.target.value));
              setSlot('');
            }}
          >
            {visitSlots(0).length ? <option value={0}>{t('visit.today', 'Today')}</option> : null}
            <option value={1}>{t('visit.tomorrow', 'Tomorrow')}</option>
          </select>
          <select
            className="a-select"
            aria-label={t('agent.visitTime.time', 'Time')}
            value={slot}
            onChange={(e) => setSlot(e.target.value)}
          >
            <option value="">{t('agent.visitTime.pick', '— Choose a time —')}</option>
            {slots.map((s) => (
              <option key={s.from} value={s.from}>
                {label(s.from, s.to)}
              </option>
            ))}
          </select>
          <div className="visit-time__row">
            <button type="submit" className="a-btn-save" disabled={busy || !slot}>
              {t('agent.visitTime.send', 'Tell the sellers')}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={busy}>
              {t('common.cancel', 'Cancel')}
            </button>
          </div>
        </form>
      ) : (
        <div className="visit-time__row">
          <button
            type="button"
            onClick={start}
            disabled={busy}
            aria-label={`${live.length ? t('agent.visitTime.change', 'Change time') : t('agent.visitTime.setBtn', 'Set collection time')} — ${village}`}
          >
            {live.length
              ? t('agent.visitTime.change', 'Change time')
              : t('agent.visitTime.setBtn', 'Set collection time')}
          </button>
          {live.length ? (
            <button type="button" onClick={() => void save(null)} disabled={busy}>
              {t('agent.visitTime.clear', 'I can’t come')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
