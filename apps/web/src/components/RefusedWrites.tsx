import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sheet, Button } from '@marutham/ui';
import { subscribeRefused, dismissRefused, cacheGet } from '@marutham/api-client';
import { fmtMoney, type OrderDetail, type QueuedRequest } from '@marutham/lib';
import { refusedKind, type Kind } from './refusedKind';

/* Work saved with no signal that the server then REFUSED (AGT-03).
 *
 * Before this, a refused replay was deleted in silence: an agent could confirm a
 * cash delivery at a doorstep, walk away, and the delivery never existed. Now the
 * refused write is kept and this red bar stays on screen, in every portal shell,
 * until the person opens it and dismisses each item. It does not retry: a refusal
 * (most often 409, "the parcel already moved on") will not succeed on replay. */

function orderIdOf(e: QueuedRequest): string | null {
  const m = /^\/orders\/([^/]+)\//.exec(e.path);
  return m ? m[1] : null;
}

export function RefusedWrites() {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<QueuedRequest[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => subscribeRefused(setItems), []);
  useEffect(() => {
    if (open && items.length === 0) setOpen(false);
  }, [open, items.length]);

  if (items.length === 0) return null;

  const label = (k: Kind) =>
    ({
      deliver: t('agent.refused.kind.deliver', 'Delivery'),
      verify: t('agent.refused.kind.verify', 'Verification'),
      failed: t('agent.refused.kind.failed', 'Failed delivery attempt'),
      scan: t('agent.refused.kind.scan', 'Parcel scan'),
      other: t('agent.refused.kind.other', 'Update'),
    })[k];

  const when = (ms: number) =>
    new Date(ms).toLocaleString(i18n.language === 'ta' ? 'ta-IN' : 'en-IN', {
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Kolkata',
    });

  return (
    <>
      <button type="button" className="refused-bar" onClick={() => setOpen(true)}>
        <span aria-hidden="true">⚠</span>
        <span className="refused-bar__msg">
          {t('agent.refused.bar', {
            count: items.length,
            defaultValue_one: '1 saved update was NOT accepted. Tap to see what did not happen.',
            defaultValue_other:
              '{{count}} saved updates were NOT accepted. Tap to see what did not happen.',
          })}
        </span>
      </button>
      <Sheet
        open={open}
        title={t('agent.refused.title', 'Updates not accepted')}
        onClose={() => setOpen(false)}
        backLabel={t('common.back', 'Back')}
      >
        <p className="refused-intro">
          {t(
            'agent.refused.intro',
            'These were saved on your phone with no signal, but the server refused them, so they were NOT recorded. Check each one and call your hub if needed.',
          )}
        </p>
        <ul className="refused-list">
          {items.map((e) => {
            const kind = refusedKind(e);
            const id = orderIdOf(e);
            const saved = id ? cacheGet<OrderDetail>('order:' + id)?.data.order : undefined;
            const code = saved?.code || (id ? id.slice(0, 8).toUpperCase() : '');
            const cod = kind === 'deliver' && saved?.pay_method === 'Cash on Delivery';
            return (
              <li key={e.id} className="refused-item">
                <div className="refused-item__head">
                  <strong>{label(kind)}</strong>
                  {code ? <span className="refused-item__code">{code}</span> : null}
                </div>
                <div className="refused-item__meta">
                  {t('agent.refused.savedAt', {
                    time: when(e.createdAt),
                    defaultValue: 'Saved {{time}}',
                  })}
                </div>
                {e.refused?.status === 409 ? (
                  <div className="refused-item__why">
                    {t(
                      'agent.refused.moved',
                      'This parcel had already been updated by someone else, so your step was not applied.',
                    )}
                  </div>
                ) : null}
                {e.refused?.message ? (
                  <div className="refused-item__server">{e.refused.message}</div>
                ) : null}
                {cod ? (
                  <div className="refused-item__cod">
                    {t('agent.refused.cod', {
                      amount: fmtMoney(saved?.total),
                      defaultValue:
                        'Cash on Delivery ({{amount}}): this delivery was NOT recorded. Keep any cash you collected and call your hub before doing anything else.',
                    })}
                  </div>
                ) : null}
                <Button type="button" variant="ghost" onClick={() => void dismissRefused(e.id)}>
                  {t('agent.refused.dismiss', 'I have dealt with this')}
                </Button>
              </li>
            );
          })}
        </ul>
      </Sheet>
    </>
  );
}
