import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  FIELD_LABEL_CLASS,
  FilterChips,
  INPUT_CLASS,
  Modal,
  QtyStepper,
  Select,
  Spinner,
} from '@marutham/ui';
import { api, type HubCondition } from '@marutham/api-client';
import type { Order } from '@marutham/lib';
import { PhotoCapture } from '../../components/PhotoCapture';
import { useToast } from '../../components/Toast';
import { getCurrentPosition } from '../../native/geolocation';

/* The arrival check (HUB-04). Count and condition are required; a photo only when something
 * is wrong, so a good parcel is two taps. The server holds the same rules. */
export function HubCheckInModal({
  order,
  onClose,
  onDone,
}: {
  order: Order | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [expected, setExpected] = useState<number | null>(null);
  const [count, setCount] = useState(0);
  const [condition, setCondition] = useState<HubCondition | ''>('');
  const [note, setNote] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A manager may act for more than one hub; hub staff normally have a single choice.
  const places = order?.hub_leg?.receive ?? [];
  const last = order?.hub_leg?.last ?? null;
  const [hubId, setHubId] = useState('');

  useEffect(() => {
    if (!order) return;
    let active = true;
    const only = order.hub_leg?.receive ?? [];
    setHubId(only.length === 1 ? only[0].id : '');
    setExpected(null);
    setCount(0);
    setCondition('');
    setNote('');
    setPhoto(null);
    setError(null);
    api
      .getOrder(order.id)
      .then((d) => {
        if (!active) return;
        // A line the VCO weighed at zero never travelled.
        const n = d.items.filter(
          (i) => i.verified_qty == null || Number(i.verified_qty) > 0,
        ).length;
        setExpected(n);
        setCount(n);
      })
      .catch(
        (e) => active && setError(e instanceof Error ? e.message : t('admin.hub.actionFailed')),
      );
    return () => {
      active = false;
    };
  }, [order, t]);

  const problem =
    expected !== null && (count !== expected || (!!condition && condition !== 'good'));
  const blocked =
    (places.length > 1 && !hubId) ||
    expected === null ||
    count < 1 ||
    !condition ||
    (problem && !photo);

  async function submit() {
    if (!order || !condition) return;
    setBusy(true);
    try {
      // Best-effort: a hub with no GPS signal still takes the parcel in.
      const fix = await getCurrentPosition(5000);
      const check = {
        items: count,
        condition,
        note: note.trim() || undefined,
        photo: photo || undefined,
        coords: fix ? { lat: fix.lat, lng: fix.lng } : undefined,
      };
      if (hubId && last && hubId !== last.id) await api.receiveAtStop(order.id, hubId, check);
      else await api.checkInAtHub(order.id, order.stage, check);
      toast(t('admin.hub.checkedIn'), 'ok');
      onDone();
    } catch (e) {
      toast(e instanceof Error ? e.message : t('admin.hub.actionFailed'), 'er');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={!!order}
      title={t('admin.hubCheck.title', 'Check the parcel')}
      subtitle={order?.code}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('admin.hub.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={busy || blocked}>
            {busy ? '…' : t('admin.hubCheck.receive', 'Receive parcel')}
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : expected === null ? (
        <Spinner />
      ) : (
        <div className="flex flex-col gap-4">
          {places.length > 1 ? (
            <label>
              <span className={FIELD_LABEL_CLASS}>{t('admin.hubStop.at', 'Received at')}</span>
              <Select value={hubId} onChange={(e) => setHubId(e.target.value)}>
                <option value="">{t('admin.vco.pickHub', '— Choose a hub —')}</option>
                {places.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </Select>
            </label>
          ) : null}
          {hubId && last && hubId !== last.id ? (
            <p className="text-sm text-fg" role="status">
              {t('admin.hubStop.goesOn', 'This parcel then goes on to {{hub}}.', {
                hub: last.name,
              })}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className={FIELD_LABEL_CLASS}>
                {t('admin.hubCheck.items', 'Items that arrived')}
              </div>
              <div className="text-2xs text-fg-muted">
                {t('admin.hubCheck.expected', 'Expected: {{n}}', { n: expected })}
              </div>
            </div>
            <QtyStepper
              value={count}
              onChange={setCount}
              integer
              labels={{
                decrease: t('admin.hubCheck.fewer', 'One fewer'),
                quantity: t('admin.hubCheck.items', 'Items that arrived'),
                increase: t('admin.hubCheck.more', 'One more'),
              }}
            />
          </div>
          {count < 1 ? (
            <p className="text-2xs text-danger" role="status">
              {t(
                'admin.hubCheck.nothing',
                'If nothing arrived, do not receive it. Call whoever was bringing it.',
              )}
            </p>
          ) : null}

          <div>
            <div className={FIELD_LABEL_CLASS}>{t('admin.hubCheck.condition', 'Condition')}</div>
            <FilterChips
              aria-label={t('admin.hubCheck.condition', 'Condition')}
              options={(['good', 'damaged', 'spoiled'] as const).map((c) => ({
                value: c,
                label: t(`admin.hubCheck.${c}`),
              }))}
              value={condition}
              onChange={(v) => setCondition(v as HubCondition)}
            />
          </div>

          <div>
            <PhotoCapture
              value={photo}
              onChange={setPhoto}
              label={t('admin.hubCheck.photo', 'Add photo')}
            />
            <p
              className={`mt-1 text-2xs ${problem && !photo ? 'text-danger' : 'text-fg-muted'}`}
              role="status"
            >
              {problem
                ? t('admin.hubCheck.photoNeeded', 'A photo is needed, because something is wrong.')
                : t('admin.hubCheck.photoOptional', 'Optional when everything is fine.')}
            </p>
          </div>

          <label>
            <span className={FIELD_LABEL_CLASS}>{t('admin.hubCheck.note', 'Note (optional)')}</span>
            <textarea
              className={INPUT_CLASS}
              rows={2}
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        </div>
      )}
    </Modal>
  );
}
