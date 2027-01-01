import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, FIELD_LABEL_CLASS, Modal, Select, Spinner } from '@marutham/ui';
import { api } from '@marutham/api-client';
import type { Order } from '@marutham/lib';
import { useToast } from '../../components/Toast';

type Hubs = Awaited<ReturnType<typeof api.getNextHubs>>['hubs'];

/* Send a parcel from this hub to the next one (HUB-08). The last hub is picked already; a
 * main hub can be chosen when the parcel travels through it. */
export function HubSendModal({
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
  const [hubs, setHubs] = useState<Hubs | null>(null);
  const [hubId, setHubId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastId = order?.hub_leg?.last?.id;

  useEffect(() => {
    if (!order) return;
    let active = true;
    setHubs(null);
    setHubId('');
    setError(null);
    api
      .getNextHubs(order.id)
      .then((r) => {
        if (!active) return;
        setHubs(r.hubs);
        setHubId(r.hubs.find((h) => h.id === lastId)?.id ?? '');
      })
      .catch(
        (e) => active && setError(e instanceof Error ? e.message : t('admin.hub.actionFailed')),
      );
    return () => {
      active = false;
    };
  }, [order, lastId, t]);

  async function submit() {
    if (!order || !hubId) return;
    setBusy(true);
    try {
      await api.sendFromHub(order.id, hubId);
      toast(t('admin.hubStop.sent', 'Parcel sent on.'), 'ok');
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
      title={`🚚 ${t('admin.hubStop.sendTitle', 'Send the parcel on')}`}
      subtitle={order?.code}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('admin.hub.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={busy || !hubId}>
            {busy ? '…' : t('admin.hubStop.send', 'Send on')}
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : hubs === null ? (
        <Spinner />
      ) : hubs.length === 0 ? (
        <p className="text-sm text-danger" role="alert">
          {t('admin.hubStop.noHubs', 'No hub to send it to. The last hub may be switched off.')}
        </p>
      ) : (
        <label>
          <span className={FIELD_LABEL_CLASS}>{t('admin.hubStop.to', 'Going to')}</span>
          <Select value={hubId} onChange={(e) => setHubId(e.target.value)}>
            <option value="">{t('admin.vco.pickHub', '— Choose a hub —')}</option>
            {hubs.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name} (
                {h.id === lastId
                  ? t('admin.hubStop.lastHub', 'last hub')
                  : t('admin.hubStop.mainHub', 'main hub')}
                )
              </option>
            ))}
          </Select>
        </label>
      )}
    </Modal>
  );
}
