import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, EmptyState, Modal, Select, Spinner, StatTile } from '@marutham/ui';
import { api, ApiError, type EligibleAgent } from '@marutham/api-client';
import {
  fmtDate,
  fmtMoney,
  groupHubQueue,
  payMethodKey,
  minutesUntil,
  type Order,
} from '@marutham/lib';
import { useAuth } from '../../auth/AuthContext';
import { useToast } from '../../components/Toast';
import { useAdminGeo } from './AdminGeoContext';
import { AdminGeoFilter } from './AdminGeoFilter';
import { HubCheckInModal } from './HubCheckInModal';
import { HubSendModal } from './HubSendModal';
import { FactoryDuo, TruckDuo } from '../../components/icons';

/* Hub Incharge queue — the last section the legacy console still owned.
 *
 * A hub-routed order meets the hub twice. It ARRIVES: the Incharge checks it and accepts
 * it into the hub (In Transit → At Hub), a custody event only hub staff may do. Then
 * it is HANDED OVER, which is deliberately two acts by two people — the Incharge
 * NAMES the last-mile agent (POST /assign, no status change) and that agent scans
 * their own pickup (At Hub → Picked Up) out in the agent app. So the second button
 * here assigns; it does not advance the order.
 *
 * A parcel bound for another hub stops here first (HUB-08): the hub checks it in, then
 * sends it on. Its status stays In Transit; `hub_leg` from the server says where it is.
 *
 * The list is fetched with ?route=hub and scoped server-side, so a District
 * Manager sees their district's hub and a Hub Incharge sees theirs. Stage rules
 * come from @marutham/lib/hub, which mirrors what POST /scan will actually
 * accept, so the screen never offers a button the server would refuse. */

export function HubQueuePage() {
  const { t } = useTranslation();
  const { user } = useAuth();

  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checkingIn, setCheckingIn] = useState<Order | null>(null);
  const [dispatching, setDispatching] = useState<Order | null>(null);
  const [sending, setSending] = useState<Order | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getOrders({ route: 'hub' });
      setOrders(res.orders || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('admin.hub.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Filter the hub queue to the console-wide district pick. A Hub Incharge is
  // already scoped to their own hub server-side (the bar is hidden for them);
  // Head Office sees every hub and can drill into one district here.
  const { inGeoScope } = useAdminGeo();
  // Either end counts: a hub works parcels bound for it from another district too.
  const scoped = orders.filter((o) => inGeoScope(o.district) || inGeoScope(o.delivery_district));
  const { arriving, toSend, passing, ready } = groupHubQueue(scoped);

  return (
    <>
      <h1 className="mb-1 text-xl font-bold text-primary">🏭 {t('admin.hub.title')}</h1>
      <p className="mb-4 text-2xs text-fg-muted">
        {user?.district
          ? t('admin.hub.subDistrict', { district: user.district })
          : t('admin.hub.sub')}
      </p>

      <AdminGeoFilter className="mb-4" />

      <div className="mb-4 grid grid-cols-2 gap-3">
        <StatTile
          label={t('admin.hub.arriving')}
          value={String(arriving.length)}
          icon={<TruckDuo />}
          tone="green"
        />
        <StatTile
          label={t('admin.hub.ready')}
          value={String(ready.length)}
          icon={<FactoryDuo />}
          tone="green"
        />
      </div>

      {error ? (
        <p className="mb-3 text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}

      {loading ? (
        <Spinner />
      ) : (
        <div className="flex flex-col gap-6">
          <Section title={t('admin.hub.arrivingSection', { count: arriving.length })}>
            {arriving.length === 0 ? (
              <EmptyState icon="🚚">{t('admin.hub.noArriving')}</EmptyState>
            ) : (
              arriving.map((o) => (
                <HubCard
                  key={o.id}
                  order={o}
                  tone="arriving"
                  toneLabel={t('admin.hub.awaitingCheckin')}
                  action={
                    <Button block onClick={() => setCheckingIn(o)}>
                      ✓ {t('admin.hub.markArrived')}
                    </Button>
                  }
                />
              ))
            )}
          </Section>

          {toSend.length ? (
            <Section title={t('admin.hubStop.sendSection', { count: toSend.length })}>
              {toSend.map((o) => (
                <HubCard
                  key={o.id}
                  order={o}
                  tone="ready"
                  toneLabel={t('admin.hubStop.goesOn', 'This parcel then goes on to {{hub}}.', {
                    hub: o.hub_leg?.last?.name ?? '—',
                  })}
                  action={
                    <Button block onClick={() => setSending(o)}>
                      🚚 {t('admin.hubStop.send', 'Send on')}
                    </Button>
                  }
                />
              ))}
            </Section>
          ) : null}

          <Section title={t('admin.hub.readySection', { count: ready.length })}>
            {ready.length === 0 ? (
              <EmptyState icon="🏭">{t('admin.hub.noReady')}</EmptyState>
            ) : (
              ready.map((o) => (
                <HubCard
                  key={o.id}
                  order={o}
                  tone="ready"
                  toneLabel={t('admin.hub.readyToDispatch')}
                  action={
                    <Button block onClick={() => setDispatching(o)}>
                      🛵{' '}
                      {o.agent_name
                        ? t('admin.hub.reassign', 'Reassign Agent')
                        : t('admin.hub.assign', 'Assign Agent')}
                    </Button>
                  }
                />
              ))
            )}
          </Section>

          {passing.length ? (
            <Section title={t('admin.hubStop.passingSection', { count: passing.length })}>
              {passing.map((o) => (
                <HubCard
                  key={o.id}
                  order={o}
                  tone="arriving"
                  toneLabel={
                    o.hub_leg?.at
                      ? t('admin.hubStop.isAt', 'At {{hub}}', { hub: o.hub_leg.at.name })
                      : t('admin.hubStop.onWay', 'On the way to {{hub}}', {
                          hub: (o.hub_leg?.to ?? o.hub_leg?.last)?.name ?? '—',
                        })
                  }
                  action={null}
                />
              ))}
            </Section>
          ) : null}
        </div>
      )}

      <HubSendModal
        order={sending}
        onClose={() => setSending(null)}
        onDone={() => {
          setSending(null);
          void load();
        }}
      />

      <HubCheckInModal
        order={checkingIn}
        onClose={() => setCheckingIn(null)}
        onDone={() => {
          setCheckingIn(null);
          void load();
        }}
      />

      <DispatchModal
        order={dispatching}
        onClose={() => setDispatching(null)}
        onDone={() => {
          setDispatching(null);
          void load();
        }}
      />
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-2xs font-bold uppercase tracking-wide text-fg-muted">{title}</h2>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}

function HubCard({
  order,
  tone,
  toneLabel,
  action,
}: {
  order: Order;
  tone: 'arriving' | 'ready';
  toneLabel: string;
  action: React.ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const bg = tone === 'arriving' ? 'var(--warning-bg)' : 'var(--success-bg)';
  const fg = tone === 'arriving' ? 'var(--warning-fg)' : 'var(--success-fg)';
  // From → to, naming the districts only when the parcel crosses between two.
  const crosses = !!order.delivery_district && order.delivery_district !== order.district;
  const place = (village?: string | null, district?: string | null) =>
    [village, crosses ? district : null].filter(Boolean).join(', ');
  const route = [
    ...new Set([
      place(order.village, order.district),
      place(order.delivery_village, order.delivery_district),
    ]),
  ]
    .filter(Boolean)
    .join(' → ');

  return (
    <Card>
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-fg">
            {order.code || order.id.slice(0, 8).toUpperCase()}
          </div>
          <div className="mt-0.5 text-2xs text-fg-muted">
            {fmtDate(order.created_at, i18n.language)}
            {/* Arriving: who is bringing it in (the VCO → hub carrier). At the hub:
                the last-mile agent, and whether they have accepted the job yet. */}
            {tone === 'arriving' && order.collection_agent_name && !order.stop_hub_id
              ? ` · 🚚 ${t('admin.hub.bringing', 'Bringing: {{name}}', { name: order.collection_agent_name })}`
              : ''}
            {tone !== 'arriving' && order.agent_name
              ? ` · 🛵 ${order.agent_name}${
                  order.agent_assign_status === 'pending'
                    ? ` (${t('admin.hub.awaitingAccept', 'waiting to accept')})`
                    : minutesUntil(order.agent_pickup_deadline) === 0
                      ? ` (⚠ ${t('admin.hub.pickupLate', 'pickup is late')})`
                      : ''
                }`
              : ''}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-sm font-bold text-fg">{fmtMoney(order.total)}</div>
          <div className="text-2xs text-fg-muted">
            {order.pay_method ? t(payMethodKey(order.pay_method), order.pay_method) : ''}
          </div>
        </div>
      </div>

      <span
        className="mb-3 inline-block rounded-sm px-2 py-1 text-2xs font-semibold"
        style={{ background: bg, color: fg }}
      >
        {toneLabel}
      </span>

      {route ? <div className="mb-3 text-2xs text-fg-muted">📍 {route}</div> : null}
      {typeof order.item_count === 'number' ? (
        <div className="mb-3 text-2xs text-fg-muted">
          {t('admin.hub.items', { count: order.item_count })}
        </div>
      ) : null}

      {action}
    </Card>
  );
}

/* Last-mile assignment. The server matches delivery agents to the consumer's
 * village and we preselect the first match — but "Assign later" stays a real
 * option, because a hub cannot hold an order hostage for want of an agent. */
function DispatchModal({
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

  const [matched, setMatched] = useState<EligibleAgent[]>([]);
  const [others, setOthers] = useState<EligibleAgent[]>([]);
  const [village, setVillage] = useState<string | null>(null);
  const [agentId, setAgentId] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!order) return;
    let active = true;
    setLoading(true);
    setAgentId('');
    api
      .getEligibleAgents(order.id, 'delivery')
      .then((res) => {
        if (!active) return;
        const m = res.matched || [];
        const all = res.all || [];
        setMatched(m);
        setOthers(all.filter((a) => !m.some((x) => x.id === a.id)));
        setVillage(res.village ?? null);
        // Auto-select the best coverer who is on duty; never someone who is not.
        const best = m.find((a) => a.ready_today);
        if (best) setAgentId(best.id);
      })
      .catch(() => active && toast(t('admin.hub.agentsFailed'), 'er'))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [order, toast, t]);

  // Option text carries the availability signal a <select> can't badge.
  const agentLabel = (a: EligibleAgent) => {
    let s = a.name;
    if (a.vehicle) s += ` · ${a.vehicle}`;
    s += a.ready_today
      ? ` · ✅ ${t('agent.assign.readyToday', 'On duty')}`
      : ` · ⏸ ${t('agent.assign.away', 'Off duty')}`;
    if (a.distance_m != null) {
      s += ` · ${t('agent.assign.km', { km: (a.distance_m / 1000).toFixed(1) })}`;
    }
    return s;
  };

  async function confirm() {
    if (!order) return;
    // Assignment is not a status change, so there is no stage to assert and nothing
    // a replay could mis-advance — the risk that made the old dispatch call assert
    // its stage is gone with the dispatch. An agent is required: "assign later"
    // would leave the parcel with no one able to scan it out of the hub.
    if (!agentId) {
      toast(t('admin.hub.agentRequired', 'Pick a delivery agent.'), 'er');
      return;
    }
    void submit(false);
  }

  // Does the assign, offering a senior admin one confirmed retry when the server
  // blocks an out-of-region agent. `force` is never sent silently — only after the
  // confirm below — so an out-of-region assignment always lands in the timeline.
  async function submit(force: boolean) {
    if (!order || !agentId) return;
    setBusy(true);
    try {
      const res = await api.assignAgent(order.id, agentId, force);
      toast(res.message || t('admin.hub.assigned', 'Delivery agent assigned.'), 'ok');
      onDone();
    } catch (e) {
      const payload =
        e instanceof ApiError && e.payload && typeof e.payload === 'object'
          ? (e.payload as { reason?: string; can_override?: boolean })
          : null;
      if (payload?.can_override && !force) {
        const msg = e instanceof Error ? e.message : '';
        setBusy(false);
        if (
          window.confirm(
            `${msg}\n\n${t('admin.hub.overrideConfirm', 'Assign anyway? This will be logged.')}`,
          )
        ) {
          void submit(true);
        }
        return;
      }
      toast(e instanceof Error ? e.message : t('admin.hub.actionFailed'), 'er');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={!!order}
      title={`🛵 ${t('admin.hub.assignTitle', 'Assign Delivery Agent')}`}
      subtitle={order?.code || undefined}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('admin.hub.cancel')}
          </Button>
          <Button onClick={() => void confirm()} disabled={busy || loading}>
            {busy ? '…' : `🛵 ${t('admin.hub.assign', 'Assign Agent')}`}
          </Button>
        </>
      }
    >
      {loading ? (
        <Spinner />
      ) : (
        <>
          <p className="mb-2 text-2xs text-fg-muted">
            {t('admin.hub.deliveryVillage')}: <b className="text-primary">{village || '—'}</b>
          </p>

          <p
            className="mb-3 rounded-sm p-2 text-2xs"
            style={
              matched.length
                ? { background: 'var(--success-bg)', color: 'var(--success-fg)' }
                : { background: 'var(--warning-bg)', color: 'var(--warning-fg)' }
            }
          >
            {matched.length
              ? t('admin.hub.matched', { count: matched.length })
              : t('admin.hub.noMatch')}
          </p>

          <label
            className="mb-1 block text-2xs font-bold uppercase tracking-wide text-fg-muted"
            htmlFor="hub-agent"
          >
            {t('admin.hub.agent')}
          </label>
          <Select id="hub-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            <option value="">— {t('admin.hub.pickAgent', 'Select an agent')} —</option>
            {matched.length ? (
              <optgroup label={t('admin.hub.covers', { village: village || '' })}>
                {matched.map((a) => (
                  <option key={a.id} value={a.id}>
                    {agentLabel(a)}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {others.length ? (
              <optgroup label={t('admin.hub.otherAgents')}>
                {others.map((a) => (
                  <option key={a.id} value={a.id}>
                    {agentLabel(a)}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        </>
      )}
    </Modal>
  );
}
