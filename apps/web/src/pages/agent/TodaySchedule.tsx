import { useTranslation } from 'react-i18next';
import { fmtDate } from '@marutham/lib';
import type { CollectionSchedule } from '@marutham/api-client';
import { FieldContacts } from './FieldContacts';
import { VisitTime } from './VisitTime';

/* The VCO's round for the day (VCO-09): one stop per seller, village by village, in the
 * order the server ranks them (villages with something ready first). */
export function TodaySchedule({
  schedule,
  onVerify,
  onChanged,
}: {
  /** null = could not be loaded; undefined = a server that does not send it. */
  schedule: CollectionSchedule | null | undefined;
  onVerify: (orderId: string) => void;
  /** A collection time was saved: read the list again. */
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation();
  if (schedule === undefined) return null;

  const title = `🗓️ ${t('agent.sched.title', "Today's collections")}`;
  if (schedule === null) {
    return (
      <div className="fd-card">
        <h3>{title}</h3>
        <p className="field-contact__none" role="alert">
          ⚠ {t('agent.sched.failed', 'Your collection list could not be loaded. Refresh to retry.')}
        </p>
      </div>
    );
  }

  return (
    <div className="fd-card">
      <div className="fd-head">
        <div>
          <h3>{title}</h3>
          <div className="fd-sub">
            {schedule.stops.length
              ? `${t('agent.sched.ready', { count: schedule.ready })} · ${t('agent.sched.coming', { count: schedule.coming })}`
              : t('agent.sched.none', 'Nothing to collect right now.')}
          </div>
        </div>
      </div>
      {schedule.stops.map((s, i) => {
        const failed = s.orders.reduce((n, o) => Math.max(n, o.attempts), 0);
        const village = s.village || t('agent.sched.noVillage', 'Village not recorded');
        return (
          <div key={s.orders[0].id}>
            {i === 0 || schedule.stops[i - 1].village !== s.village ? (
              <>
                <div className="fd-subhead">📍 {village}</div>
                <VisitTime
                  village={village}
                  orders={schedule.stops
                    .filter((x) => x.village === s.village)
                    .flatMap((x) => x.orders)}
                  onSaved={onChanged}
                />
              </>
            ) : null}
            {s.contact ? (
              <FieldContacts contacts={{ sellers: [s.contact] }} />
            ) : (
              <div className="field-contact">
                <div className="field-contact__name">
                  {s.name || t('agent.contact.noName', 'Name not recorded')}
                </div>
              </div>
            )}
            {failed ? (
              <div className="delv-card__assign delv-card__assign--none">
                ⚠{' '}
                {t('agent.notReady.visits', {
                  count: failed,
                  defaultValue: 'Not collected on {{count}} visit(s).',
                })}
              </div>
            ) : null}
            <ul className="sched-orders">
              {s.orders.map((o) => (
                <li key={o.id}>
                  <span>
                    <b>{o.code}</b>
                    <small>{fmtDate(o.created_at, i18n.language)}</small>
                  </span>
                  {o.status === 'Packed' ? (
                    <button
                      type="button"
                      className="a-btn-save"
                      onClick={() => onVerify(o.id)}
                      aria-label={`${t('agent.sched.verify', 'Verify')} ${o.code}`}
                    >
                      {t('agent.sched.verify', 'Verify')}
                    </button>
                  ) : (
                    <small>{t('agent.sched.packing', 'Still being packed')}</small>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
