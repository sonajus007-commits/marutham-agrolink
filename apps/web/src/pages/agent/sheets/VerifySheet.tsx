import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sheet, Spinner, ActionBar } from '@marutham/ui';
import {
  api,
  OfflineQueuedError,
  type EligibleAgent,
  type DeliveryHubCandidate,
  type VerifyItem,
  type PackingQuality,
  readThrough,
  type EligibleAgentsResponse,
} from '@marutham/api-client';
import type { Order, OrderItem } from '@marutham/lib';
import { useToast } from '../../../components/Toast';
import { SavedCopyNote } from '../../../components/SavedCopyNote';
import { PhotoCapture } from '../../../components/PhotoCapture';
import { useAuth } from '../../../auth/AuthContext';
import { getCurrentPosition } from '../../../native/geolocation';
import { AgentPicker } from '../AgentPicker';
import { FieldContacts } from '../FieldContacts';
import { defaultAgentId } from '../agentPick';
import { VerifyLine, isLineDone, type LineCheck } from './VerifyLine';
import { NotReadyForm } from './NotReadyForm';

/** Per line, keyed by order_items.id. The box is pre-filled with the ordered quantity,
 *  but each line still has to be ticked, retyped or rejected before Verify opens. */
type Checks = Record<string, LineCheck>;
/** One optional rating of how the seller packed the parcel — a suggestion only. */
const PACKING: PackingQuality[] = ['good', 'fair', 'poor'];
/** Up to this many collection photos (the server keeps the first 3). */
const MAX_PHOTOS = 3;

export function VerifySheet({
  open,
  orderId,
  onClose,
  onChanged,
}: {
  open: boolean;
  orderId: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { user: me } = useAuth();
  // A VCO flagged can_deliver may run this order to the consumer themselves — so the
  // verifying VCO can assign it to their own id, even where the matched list is empty
  // (they need not have this village in their service_areas to hand-carry it).
  const iCanDeliver = me?.role === 'admin' && me?.admin_role === 'VCO' && !!me?.can_deliver;
  const [order, setOrder] = useState<Order | null>(null);
  // Two candidate lists, one per route: the DIRECT delivery agent (matched on the
  // consumer's village) and the HUB collection agent (matched on the fulfilment
  // village). Both are ranked by distance from the pickup point.
  const [direct, setDirect] = useState<{ matched: Set<string>; all: EligibleAgent[] }>({
    matched: new Set(),
    all: [],
  });
  const [collect, setCollect] = useState<{ matched: Set<string>; all: EligibleAgent[] }>({
    matched: new Set(),
    all: [],
  });
  const [radiusKm, setRadiusKm] = useState(10);
  const [error, setError] = useState<string | null>(null);
  /** Set when the order shown is a saved copy (no signal). */
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [route, setRoute] = useState('direct');
  const [agentId, setAgentId] = useState('');
  const [collectionAgentId, setCollectionAgentId] = useState('');
  // Destination hub for a via-hub order — candidates + the deterministic suggestion.
  const [deliveryHubs, setDeliveryHubs] = useState<DeliveryHubCandidate[]>([]);
  const [suggestedHubId, setSuggestedHubId] = useState<string | null>(null);
  const [deliveryHubId, setDeliveryHubId] = useState('');
  const [busy, setBusy] = useState(false);
  // Per-line verification (migration 059): the order's lines and the VCO's checks.
  const [items, setItems] = useState<(OrderItem & { id: string })[]>([]);
  const [checks, setChecks] = useState<Checks>({});
  // Optional packing rating (migration 066) and up to 3 collection photos (060).
  const [packing, setPacking] = useState<PackingQuality | null>(null);
  const [photos, setPhotos] = useState<string[]>([]);

  useEffect(() => {
    if (!open || !orderId) return;
    let active = true;
    setOrder(null);
    setError(null);
    setSavedAt(null);
    setRoute('direct');
    setAgentId('');
    setCollectionAgentId('');
    setDirect({ matched: new Set(), all: [] });
    setCollect({ matched: new Set(), all: [] });
    setDeliveryHubs([]);
    setSuggestedHubId(null);
    setDeliveryHubId('');
    setItems([]);
    setChecks({});
    setPacking(null);
    setPhotos([]);
    setBusy(false); // the sheet stays mounted between orders — a finished verify
    // would otherwise leave the next order's button stuck on "Verifying…"
    // 'delivery' leg: the agent list is matched against the CONSUMER's delivery
    // village, because on a direct order this is the person who runs the parcel to
    // the door. Agents opt into villages via service_villages in their own profile.
    // The destination-hub candidates ride along so the "Transit to Hub" toggle is
    // instant (best-effort: a failure leaves an empty list, never blocks verify).
    // Distances are measured from where the VCO is standing (a quick fix, best-effort;
    // the server falls back to the farm pin), so agents nearest the parcel lead.
    // No signal (AGT-02): each read falls back to its last saved copy. The order
    // detail is prefetched for every parcel in the queue; the agent and hub lists
    // are saved only once the sheet has been opened with signal, so offline they
    // may be missing, and the VCO then verifies with "assign later".
    getCurrentPosition(5_000)
      .catch(() => null)
      .then((here) =>
        Promise.all([
          api.getOrderCached(orderId),
          readThrough('elig:' + orderId + ':delivery', () =>
            api.getEligibleAgents(orderId, 'delivery', here),
          ).catch((e) => ({ failed: e as unknown })),
          readThrough('elig:' + orderId + ':collection', () =>
            api.getEligibleAgents(orderId, 'collection', here),
          )
            .then((r) => r.data)
            .catch(() => null),
          readThrough('hubs:' + orderId, () => api.getDeliveryHubs(orderId))
            .then((r) => r.data)
            .catch(() => null),
        ]),
      )
      .then(([cached, eligRes, coll, hubs]) => {
        // Live order but the agent list failed: the same hard error as before.
        // A saved order means no signal, so verify without a pre-picked agent.
        if ('failed' in eligRes) {
          if (cached.savedAt === null) throw eligRes.failed;
          return [cached, { matched: [], all: [] } as EligibleAgentsResponse, coll, hubs] as const;
        }
        return [cached, eligRes.data, coll, hubs] as const;
      })
      .then(([cached, elig, coll, hubs]) => {
        if (!active) return;
        const ord = cached.data;
        setSavedAt(cached.savedAt);
        setOrder(ord.order);
        // Every line starts at the ordered quantity — the VCO overwrites only a
        // line whose weight differs.
        const lines = (ord.items || []).filter((it): it is OrderItem & { id: string } => !!it.id);
        setItems(lines);
        setChecks(
          Object.fromEntries(
            lines.map((it) => {
              const n = Number(it.qty);
              return [
                it.id,
                { qty: Number.isFinite(n) ? n : null, checked: false, reject: null } as LineCheck,
              ];
            }),
          ),
        );
        // Only an agent on duty today can be pre-selected — the nearest within the
        // radius, else one covering the village. None on duty → "assign later".
        const d = { matched: new Set((elig.matched || []).map((a) => a.id)), all: elig.all || [] };
        setDirect(d);
        setAgentId(defaultAgentId(d.all, d.matched, me?.id));
        if (elig.radius_km) setRadiusKm(elig.radius_km);
        if (coll) {
          const c = {
            matched: new Set((coll.matched || []).map((a) => a.id)),
            all: coll.all || [],
          };
          setCollect(c);
          setCollectionAgentId(defaultAgentId(c.all, c.matched, me?.id));
        }
        if (hubs) {
          setDeliveryHubs(hubs.hubs || []);
          setSuggestedHubId(hubs.suggested_hub_id);
          // Pre-select what the order already carries, else the suggestion.
          setDeliveryHubId(hubs.current_hub_id || hubs.suggested_hub_id || '');
        }
      })
      .catch(
        (e) =>
          active &&
          setError(e instanceof Error ? e.message : t('agent.err.order', 'Failed to load order')),
      );
    return () => {
      active = false;
    };
  }, [open, orderId]);

  async function confirm() {
    if (!orderId || !order) return;
    const stage = order.stage;
    // Every scan asserts the stage it saw, so without one there is nothing safe to
    // send. GET /orders/:id selects *, so this cannot happen in practice — but a
    // silent weaker request is worse than saying so.
    if (openCount > 0) {
      toast(t('agent.verify.checkAll', 'Weigh and tick every item, or reject it.'), 'er');
      return;
    }
    if (typeof stage !== 'number') {
      toast(
        t('agent.err.noStage', 'Could not read this order’s stage. Reload and try again.'),
        'er',
      );
      return;
    }
    setBusy(true);
    try {
      // Best-effort collection location; a declined permission never blocks verify.
      const coords = (await getCurrentPosition()) ?? undefined;
      // The weighed quantity of every line — the server refuses a verify without.
      const itemChecks: VerifyItem[] = items.map((it) => {
        const c = checks[it.id];
        return c.reject
          ? { id: it.id, reject_reason: c.reject }
          : { id: it.id, verified_qty: c.qty };
      });
      // Collection points are rural and often have no signal, so this is queueable.
      // The stage guard matters most here: replayed a stage late, this same body would
      // land on the pick-up branch and make the VCO the delivery agent, silently
      // discarding the route and agent they chose.
      const res = await api.verifyOrderOffline(orderId, stage, {
        route,
        // One agent per route — never both: each picker is pre-seeded on load, so the
        // hidden one's selection must not ride along when the toggle changes.
        agent_id: route === 'hub' ? undefined : agentId || undefined,
        collection_agent_id: route === 'hub' ? collectionAgentId || undefined : undefined,
        // The destination hub only applies to a via-hub order (ignored for direct).
        delivery_hub_id: route === 'hub' ? deliveryHubId || undefined : undefined,
        coords,
        items: itemChecks.length ? itemChecks : undefined,
        packing_quality: packing || undefined,
        proof_photos: photos.length ? photos : undefined,
      });
      /* Our own wording, not res.message: the server's is English prose composed
       * server-side ("Order advanced to: Picked Up."), so echoing it would put an
       * English sentence in a Tamil toast. */
      toast(
        allRejected
          ? t('agent.reject.done', 'Parcel rejected. The order is cancelled.')
          : res.note
            ? t(
                'agent.verify.doneNoAgent',
                'Verified, but that agent is off duty. Pick another agent.',
              )
            : t('agent.verify.done', 'Order verified.'),
        res.note ? 'er' : 'ok',
      );
      onChanged();
    } catch (e) {
      if (e instanceof OfflineQueuedError) {
        toast(
          t('agent.queued', 'No signal — saved on your device. It will sync automatically.'),
          'ok',
        );
        onChanged();
        return;
      }
      toast(e instanceof Error ? e.message : t('agent.verify.failed', 'Verify failed'), 'er');
      setBusy(false);
    }
  }

  const openCount = items.filter((it) => !isLineDone(checks[it.id])).length;
  // Every line refused: nothing travels, so the order is cancelled instead of verified.
  const allRejected = items.length > 0 && items.every((it) => checks[it.id]?.reject);
  // Rejecting everything costs the seller, so it needs a photo, unless there was nothing
  // there to photograph. The server holds the same rule.
  const needsPhoto =
    allRejected && !photos.length && items.some((it) => checks[it.id]?.reject !== 'not_available');

  const packingLabel = (q: PackingQuality) =>
    ({
      good: t('agent.verify.quality.good', 'Good'),
      fair: t('agent.verify.quality.fair', 'Fair'),
      poor: t('agent.verify.quality.poor', 'Poor'),
    })[q];

  return (
    <Sheet
      open={open}
      title={order?.code || t('agent.verify.title', 'Verify Order')}
      onClose={onClose}
      backLabel={t('common.back', 'Back')}
    >
      {error ? (
        <div style={{ textAlign: 'center', padding: 24, color: 'var(--red)', fontSize: 13 }}>
          {error}
        </div>
      ) : !order ? (
        <Spinner />
      ) : (
        <>
          {savedAt !== null ? <SavedCopyNote savedAt={savedAt} /> : null}
          <FieldContacts contacts={order.contacts} card />
          <div className="a-card">
            <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--forest)' }}>
              {order.consumer_name || t('agent.consumer', 'Consumer')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--gray)', marginTop: 2 }}>
              {t('agent.verify.village', 'Fulfilment village:')} <b>{order.village || '—'}</b>
            </div>
          </div>

          <NotReadyForm
            key={order.id}
            orderId={order.id}
            stage={order.stage}
            attempts={order.collection_attempts || 0}
            onDone={onChanged}
          />

          {/* Per-line check: the ordered quantity beside a small box pre-filled with it.
              Tapping the box selects it, so a different weight overwrites it in one go. */}
          {items.length ? (
            <div className="a-card verify-items">
              <h3>⚖️ {t('agent.verify.itemsTitle', 'Check what you received')}</h3>
              <p style={{ margin: '2px 0 6px', fontSize: 12, color: 'var(--gray)' }}>
                {t(
                  'agent.verify.itemsHelp',
                  'Weigh each item. Tick it if the weight matches, or type the weight you got.',
                )}
              </p>
              {items.map((it) => (
                <VerifyLine
                  key={it.id}
                  item={it}
                  check={checks[it.id]}
                  onChange={(next) => setChecks((prev) => ({ ...prev, [it.id]: next }))}
                />
              ))}

              {/* Packing rating — one optional, advisory row in the same card. */}
              <div className="verify-packing">
                <span className="verify-packing__label">
                  📦 {t('agent.verify.packingTitle', 'Packing')}
                  <small>{t('agent.verify.packingHelp', 'Optional')}</small>
                </span>
                <div
                  className="quality-chips"
                  role="group"
                  aria-label={t('agent.verify.packingTitle', 'Packing')}
                >
                  {PACKING.map((q) => (
                    <button
                      type="button"
                      key={q}
                      className={`quality-chip quality-chip--${q}${packing === q ? ' on' : ''}`}
                      aria-pressed={packing === q}
                      // Tap the chosen one again to clear it — the rating is optional.
                      onClick={() => setPacking(packing === q ? null : q)}
                    >
                      {packingLabel(q)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {items.length ? (
            <div className="a-card">
              <h3>📷 {t('agent.verify.proofTitle', 'Collection photos')}</h3>
              <p style={{ margin: '2px 0 10px', fontSize: 12, color: 'var(--gray)' }}>
                {t(
                  'agent.verify.proofHelp',
                  'Optional — up to 3 photos of the goods you received.',
                )}
              </p>
              <div className="photo-set">
                {photos.map((p, i) => (
                  <PhotoCapture
                    key={i}
                    value={p}
                    onChange={(v) =>
                      setPhotos((prev) =>
                        v ? prev.map((x, j) => (j === i ? v : x)) : prev.filter((_, j) => j !== i),
                      )
                    }
                    label={t('agent.verify.proofAdd', 'Add photo')}
                  />
                ))}
                {photos.length < MAX_PHOTOS ? (
                  <PhotoCapture
                    key={`add-${photos.length}`}
                    value={null}
                    onChange={(v) => v && setPhotos((prev) => [...prev, v].slice(0, MAX_PHOTOS))}
                    label={t('agent.verify.proofAddN', 'Add photo ({{n}}/{{max}})', {
                      n: photos.length + 1,
                      max: MAX_PHOTOS,
                    })}
                  />
                ) : null}
              </div>
            </div>
          ) : null}

          {allRejected ? null : (
            <>
              <div
                style={{ fontSize: 12, fontWeight: 700, color: 'var(--forest)', marginBottom: 8 }}
              >
                {t('agent.verify.route', 'Delivery route')}
              </div>
              <div className="route-toggle" style={{ marginBottom: 14 }}>
                <button
                  className={`route-btn ${route === 'direct' ? 'on' : ''}`}
                  onClick={() => setRoute('direct')}
                >
                  🛵 {t('agent.route.direct', 'Direct Delivery')}
                  <br />
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 400 }}>
                    {t('agent.route.directSub', 'to consumer')}
                  </span>
                </button>
                <button
                  className={`route-btn ${route === 'hub' ? 'on' : ''}`}
                  onClick={() => setRoute('hub')}
                >
                  🏭 {t('agent.route.hub', 'Transit to Hub')}
                  <br />
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 400 }}>
                    {t('agent.route.hubSub', 'via hub')}
                  </span>
                </button>
              </div>

              {/* A hub order: the VCO names who CARRIES it to the hub; the last-mile agent
              is the Hub Incharge's call once it has arrived. */}
              {route === 'hub' ? (
                <>
                  {/* Destination hub — where the parcel transits to. Auto-suggested from
                  the consumer's delivery area; the VCO can override. */}
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: 'var(--forest)',
                      margin: '6px 0 8px',
                    }}
                  >
                    {t('agent.verify.destHub', 'Destination hub')}
                  </div>
                  {deliveryHubs.length ? (
                    <select
                      className="a-select"
                      value={deliveryHubId}
                      onChange={(e) => setDeliveryHubId(e.target.value)}
                      aria-label={t('agent.verify.destHub', 'Destination hub')}
                      style={{ marginBottom: 8 }}
                    >
                      <option value="">— {t('agent.verify.pickHub', 'Select a hub')} —</option>
                      {deliveryHubs.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.name}
                          {h.taluk ? ` · ${h.taluk}` : ''}
                          {h.id === suggestedHubId
                            ? ` · ⭐ ${t('agent.verify.suggested', 'Suggested')}`
                            : ''}
                          {h.distance_m != null
                            ? ` · ${t('agent.assign.km', { km: (h.distance_m / 1000).toFixed(1) })}`
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div
                      style={{
                        fontSize: 11,
                        color: 'var(--warning-fg)',
                        background: 'var(--warning-bg)',
                        border: '1px solid var(--gold2)',
                        borderRadius: 8,
                        padding: '8px 10px',
                        marginBottom: 8,
                      }}
                    >
                      {t(
                        'agent.verify.noHubs',
                        'No hub found for the delivery area. It will use the hub stamped at ordering.',
                      )}
                    </div>
                  )}
                  {/* Who carries it to the hub — they collect it here and hand it to the
                  Hub Incharge. The last-mile agent is still the hub's call. */}
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: 'var(--forest)',
                      margin: '6px 0 8px',
                    }}
                  >
                    {t('agent.verify.collectionAgent', 'Agent to carry it to the hub')}
                  </div>
                  <AgentPicker
                    agents={collect.all}
                    matchedIds={collect.matched}
                    radiusKm={radiusKm}
                    value={collectionAgentId}
                    onChange={setCollectionAgentId}
                    excludeId={me?.id}
                    selfOption={
                      me?.id
                        ? {
                            id: me.id,
                            label: `🏭 ${t('agent.verify.carryMyself', 'Take it to the hub myself')}`,
                          }
                        : undefined
                    }
                    ariaLabel={t('agent.verify.collectionAgent', 'Agent to carry it to the hub')}
                  />
                  <div
                    style={{
                      fontSize: 11,
                      color: 'var(--gray)',
                      background: 'var(--surface-muted)',
                      borderRadius: 8,
                      padding: '10px 12px',
                      margin: '10px 0 14px',
                    }}
                  >
                    {t(
                      'agent.verify.hubAgentNote2',
                      'The agent hands it to the Hub Incharge. The hub assigns the last-mile delivery agent when it arrives.',
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: 'var(--forest)',
                      margin: '6px 0 8px',
                    }}
                  >
                    {t('agent.verify.deliveryAgent', 'Delivery agent')}
                  </div>
                  <AgentPicker
                    agents={direct.all}
                    matchedIds={direct.matched}
                    radiusKm={radiusKm}
                    value={agentId}
                    onChange={setAgentId}
                    excludeId={me?.id}
                    selfOption={
                      iCanDeliver && me?.id
                        ? {
                            id: me.id,
                            label: `🛵 ${t('agent.verify.deliverMyself', 'Deliver it myself')}`,
                          }
                        : undefined
                    }
                    ariaLabel={t('agent.verify.deliveryAgent', 'Delivery agent')}
                  />
                </>
              )}
            </>
          )}

          {/* Sticky action bar so Verify stays under the thumb after scrolling past
              the route toggle, hub picker and agent list. */}
          <ActionBar
            sticky
            summary={
              openCount > 0 ? (
                <span className="verify-gate" role="status">
                  ⚖️{' '}
                  {t('agent.verify.checkLeft', {
                    count: openCount,
                    defaultValue: 'Check {{count}} more item(s).',
                  })}
                </span>
              ) : needsPhoto ? (
                <span className="verify-gate" role="status">
                  📷 {t('agent.reject.needPhoto', 'Add a photo before rejecting the whole order.')}
                </span>
              ) : allRejected ? (
                <span className="verify-gate" role="status">
                  ⚠{' '}
                  {t(
                    'agent.reject.warn',
                    'This cancels the order. The customer and the seller are told.',
                  )}
                </span>
              ) : undefined
            }
          >
            <button
              className="confirm-btn"
              style={{
                marginTop: 0,
                boxShadow: 'none',
                borderRadius: 12,
                padding: 14,
                fontSize: 14,
              }}
              onClick={confirm}
              disabled={busy || openCount > 0 || needsPhoto}
            >
              {busy
                ? `⏳ ${t('agent.verify.busy', 'Verifying…')}`
                : allRejected
                  ? `✕ ${t('agent.reject.ctaAll', 'Reject and cancel order')}`
                  : /* the hub route names a carrier; the hub assigns the last mile */
                    `✓ ${
                      route === 'hub'
                        ? t('agent.verify.ctaHub', 'Verify & Send to Hub')
                        : t('agent.verify.cta', 'Verify & Assign')
                    }`}
            </button>
          </ActionBar>
        </>
      )}
    </Sheet>
  );
}
