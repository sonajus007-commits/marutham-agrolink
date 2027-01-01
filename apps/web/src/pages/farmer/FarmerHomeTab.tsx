import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Button, EmptyState, Modal, Skeleton, Spinner, StatTile } from '@marutham/ui';
import { api } from '@marutham/api-client';
import {
  farmerEarnings,
  getProductEmoji,
  groupSellerOrders,
  isOrderCancelled,
  listingPriceRs,
  listingState,
  fmtMoney,
  SELLER_ACTION_STATUSES,
  type FarmerListing,
  type Order,
  type Payout,
} from '@marutham/lib';
import {
  PackageDuo,
  TruckDuo,
  CheckCircleDuo,
  ClockDuo,
  SproutDuo,
  PlusDuo,
  WalletDuo,
  UserDuo,
  ClipboardDuo,
  XCircleDuo,
} from '../../components/icons';
import { FadeIn } from '../../components/FadeIn';
import { FarmerOrderRow } from './FarmerOrderRow';
import { FarmerOrderSheet } from './FarmerOrderSheet';
import { TodaysSupplyCard } from './TodaysSupplyCard';
import { useSellerOrderNotes } from './sellerOrderNotes';
import { ErrorState } from '../../components/ErrorState';

const FarmerInsights = lazy(() => import('./FarmerInsights'));

/** Which KPI tile's detail popup is open, if any. */
type TileView = 'accept' | 'pack' | 'rejected' | 'active' | 'delivered' | 'awaiting' | 'listings';

/** A farmer tab id the quick actions can jump to. */
export type FarmerNavTarget = 'earnings' | 'products' | 'orders' | 'profile';

/**
 * The seller's Home dashboard — the farmer-side twin of the consumer HomeTab.
 * Clickable KPI tiles open a detail popup (orders to pack / in progress /
 * delivered / awaiting payout / live listings), a Quick Actions row routes to the
 * real tabs, a "Your Listings" strip surfaces what's on sale, and a lazy Insights
 * band charts earnings, orders, status and payouts. The orders list is owned by
 * FarmerPage (shared with the Orders tab + the tab badge); payouts and listings
 * are fetched here.
 */
export function FarmerHomeTab({
  orders,
  ordersLoading,
  ordersError,
  reload,
  onGoTo,
}: {
  orders: Order[];
  ordersLoading: boolean;
  ordersError: string | null;
  reload: () => void;
  onGoTo: (target: FarmerNavTarget) => void;
}) {
  const { t } = useTranslation();
  const [payouts, setPayouts] = useState<Payout[]>([]);
  const [listings, setListings] = useState<FarmerListing[]>([]);

  // Which tile's popup is open, or null when the dashboard is at rest.
  const [view, setView] = useState<TileView | null>(null);
  // Which order's detail sheet is open (opened from a popup row).
  const [openOrder, setOpenOrder] = useState<Order | null>(null);

  const [sideError, setSideError] = useState<string | null>(null);
  const loadSide = useCallback(async () => {
    // Payouts + listings are secondary to the orders the parent already loads —
    // a failure here must not blank the dashboard, so each falls back to empty.
    // But it is FLAGGED: ₹0 earnings from a failed read must not pass for real.
    setSideError(null);
    let failed: unknown = null;
    const [p, l] = await Promise.all([
      api.getPayouts().catch((e) => {
        failed = e;
        return { payouts: [] as Payout[] };
      }),
      api.getMyListings().catch((e) => {
        failed = e;
        return { listings: [] as FarmerListing[] };
      }),
    ]);
    setPayouts(p.payouts || []);
    setListings(l.listings || []);
    if (failed) setSideError(failed instanceof Error ? failed.message : String(failed));
  }, []);

  useEffect(() => {
    void loadSide();
  }, [loadSide]);

  // Split by what the seller must do: accept → pack; rejected; then the platform's
  // part (in progress → delivered). Same grouping as the Orders tab.
  const groups = useMemo(() => groupSellerOrders(orders), [orders]);
  const earnings = useMemo(() => farmerEarnings(orders, payouts), [orders, payouts]);

  const packOrders = useMemo(
    () =>
      orders.filter(
        (o) => !isOrderCancelled(o) && SELLER_ACTION_STATUSES.includes(String(o.status ?? '')),
      ),
    [orders],
  );
  // Delivered orders with no payout record yet — the "awaiting" money bucket.
  const awaitingOrders = useMemo(() => {
    const settled = new Set(payouts.map((p) => p.order?.id).filter(Boolean));
    return groups.delivered.filter((o) => !settled.has(o.id));
  }, [groups.delivered, payouts]);

  // Live = priced and on sale (listed or confirmed for delivery).
  const liveListings = useMemo(
    () => listings.filter((l) => ['listed', 'confirmed'].includes(listingState(l))),
    [listings],
  );

  const openFromPopup = useCallback((o: Order) => {
    setView(null);
    setOpenOrder(o);
  }, []);

  if (ordersLoading && orders.length === 0) return <Spinner />;
  if (ordersError) return <ErrorState className="m-4" error={ordersError} onRetry={reload} />;

  return (
    <>
      {/* Pack-first: the seller opens the app to fulfil, so when orders are waiting
          the home leads with them — the seller-side analog of the consumer's
          storefront-first home. Absent entirely when nothing is waiting. */}
      {packOrders.length > 0 ? (
        <FadeIn>
          <section className="fm-packbanner" aria-label={t('farmer.home.pop.pack')}>
            <span className="fm-packbanner__icon" aria-hidden="true">
              <PackageDuo />
            </span>
            <div className="fm-packbanner__body">
              <div className="fm-packbanner__title">
                {t('farmer.home.pack.count', { count: packOrders.length })}
              </div>
              <div className="fm-packbanner__sub">{t('farmer.home.pack.sub')}</div>
            </div>
            <div className="fm-packbanner__cta">
              <Button onClick={() => onGoTo('orders')}>{t('farmer.home.pack.cta')} →</Button>
            </div>
          </section>
        </FadeIn>
      ) : null}

      {sideError ? (
        <ErrorState className="mb-3" error={sideError} onRetry={() => void loadSide()} />
      ) : null}

      <FadeIn>
        <div className="fm-kpis">
          <StatTile
            icon={<ClipboardDuo />}
            tone="gold"
            label={t('farmer.orders.tabAccept', 'To accept')}
            value={groups.toAccept.length}
            hint={t('farmer.home.kpi.toAcceptHint', 'New orders — accept before the window closes')}
            onClick={() => setView('accept')}
            selected={view === 'accept'}
          />
          <StatTile
            icon={<PackageDuo />}
            tone="leaf"
            label={t('farmer.orders.tabPack', 'Ready to pack')}
            value={groups.toPack.length}
            hint={t('farmer.home.kpi.toPackHint')}
            onClick={() => setView('pack')}
            selected={view === 'pack'}
          />
          <StatTile
            icon={<XCircleDuo />}
            tone="pink"
            label={t('farmer.orders.tabRejected', 'Rejected')}
            value={groups.rejected.length}
            hint={t('farmer.home.kpi.rejectedHint', 'Declined, missed or cancelled')}
            onClick={() => setView('rejected')}
            selected={view === 'rejected'}
          />
          <StatTile
            icon={<TruckDuo />}
            tone="green"
            label={t('farmer.home.kpi.inProgress')}
            value={groups.inProgress.length}
            hint={t('farmer.home.kpi.inProgressHint')}
            onClick={() => setView('active')}
            selected={view === 'active'}
          />
          <StatTile
            icon={<CheckCircleDuo />}
            tone="leaf"
            label={t('farmer.home.kpi.delivered')}
            value={groups.delivered.length}
            hint={t('farmer.home.kpi.deliveredHint')}
            onClick={() => setView('delivered')}
            selected={view === 'delivered'}
          />
          <StatTile
            icon={<ClockDuo />}
            tone="pink"
            label={t('farmer.home.kpi.awaiting')}
            value={fmtMoney(earnings.awaiting)}
            hint={t('farmer.home.kpi.awaitingHint')}
            onClick={() => setView('awaiting')}
            selected={view === 'awaiting'}
          />
          <StatTile
            icon={<SproutDuo />}
            tone="green"
            label={t('farmer.home.kpi.listings')}
            value={liveListings.length}
            hint={t('farmer.home.kpi.listingsHint')}
            onClick={() => setView('listings')}
            selected={view === 'listings'}
          />
        </div>
      </FadeIn>

      {orders.length === 0 ? (
        <FadeIn delay={0.04}>
          <EmptyState icon="🌾">
            <p>{t('farmer.home.noOrders')}</p>
            <Button style={{ marginTop: 16 }} onClick={() => onGoTo('products')}>
              {t('farmer.home.qa.addProduct')} →
            </Button>
          </EmptyState>
        </FadeIn>
      ) : null}

      <FadeIn delay={0.06}>
        <TodaysSupplyCard listings={listings} onReload={loadSide} />
      </FadeIn>

      <FadeIn delay={0.08}>
        <section className="fm-qa" aria-label={t('farmer.home.qa.title')}>
          <h2 className="fm-section-title">{t('farmer.home.qa.title')}</h2>
          <div className="fm-qa__grid">
            <QaCard
              icon={<PlusDuo />}
              tone="green"
              title={t('farmer.home.qa.addProduct')}
              subtitle={t('farmer.home.qa.addProductSub')}
              onClick={() => onGoTo('products')}
            />
            <QaCard
              icon={<PackageDuo />}
              tone="gold"
              title={t('farmer.home.qa.packOrders')}
              subtitle={
                packOrders.length > 0
                  ? t('farmer.home.qa.packOrdersSub', { count: packOrders.length })
                  : t('farmer.home.qa.packOrdersNone')
              }
              onClick={() => onGoTo('orders')}
              disabled={packOrders.length === 0}
            />
            <QaCard
              icon={<WalletDuo />}
              tone="leaf"
              title={t('farmer.home.qa.earnings')}
              subtitle={t('farmer.home.qa.earningsSub')}
              onClick={() => onGoTo('earnings')}
            />
            <QaCard
              icon={<UserDuo />}
              tone="pink"
              title={t('farmer.home.qa.profile')}
              subtitle={t('farmer.home.qa.profileSub')}
              onClick={() => onGoTo('profile')}
            />
          </div>
        </section>
      </FadeIn>

      <FadeIn delay={0.12}>
        <section className="fm-reco">
          <div className="fm-reco__head">
            <h2 className="fm-section-title">{t('farmer.home.listings.title')}</h2>
            <button type="button" className="fm-reco__all" onClick={() => onGoTo('products')}>
              {t('farmer.home.listings.all')} <span aria-hidden="true">→</span>
            </button>
          </div>
          {liveListings.length === 0 ? (
            <EmptyState icon="🌱">{t('farmer.home.listings.empty')}</EmptyState>
          ) : (
            <div className="fm-reco__strip">
              {liveListings.map((l) => {
                const name = l.product?.name || '—';
                return (
                  <button
                    key={l.id}
                    type="button"
                    className="fm-reco__card"
                    onClick={() => onGoTo('products')}
                    aria-label={`${name} — ${fmtMoney(listingPriceRs(l))}`}
                  >
                    <span className="fm-reco__emoji" aria-hidden="true">
                      {getProductEmoji(name)}
                    </span>
                    <span className="fm-reco__name">{name}</span>
                    <span className="fm-reco__price">
                      {fmtMoney(listingPriceRs(l))}
                      {l.product?.unit ? ` / ${l.product.unit}` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </FadeIn>

      {orders.length > 0 ? (
        <FadeIn delay={0.2}>
          <Suspense fallback={<Skeleton className="h-64 w-full rounded-base" />}>
            <FarmerInsights orders={orders} earnings={earnings} />
          </Suspense>
        </FadeIn>
      ) : null}

      <TileModal
        view={view}
        onClose={() => setView(null)}
        toAccept={groups.toAccept}
        toPack={groups.toPack}
        rejected={groups.rejected}
        active={groups.inProgress}
        delivered={groups.delivered}
        awaitingOrders={awaitingOrders}
        liveListings={liveListings}
        onOpenOrder={openFromPopup}
        onManageProducts={() => {
          setView(null);
          onGoTo('products');
        }}
      />

      <FarmerOrderSheet
        order={openOrder}
        open={openOrder !== null}
        onClose={() => setOpenOrder(null)}
        onChanged={() => {
          reload();
          void loadSide();
        }}
      />
    </>
  );
}

/* Tint for the action's icon chip — kept to the brand hues, mirroring StatTile. */
type QaTone = 'green' | 'leaf' | 'pink' | 'gold';
const QA_TONE_VAR: Record<QaTone, string> = {
  green: '--forest',
  leaf: '--leaf',
  pink: '--accent',
  gold: '--gold',
};

function QaCard({
  icon,
  tone = 'green',
  title,
  subtitle,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  tone?: QaTone;
  title: string;
  subtitle: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="fm-qa__card" onClick={onClick} disabled={disabled}>
      <span
        className="fm-qa__icon ma-chip"
        aria-hidden="true"
        style={{ '--chip-hue': `var(${QA_TONE_VAR[tone]})` } as CSSProperties}
      >
        {icon}
      </span>
      <span className="fm-qa__body">
        <span className="fm-qa__title">{title}</span>
        <span className="fm-qa__sub">{subtitle}</span>
      </span>
    </button>
  );
}

/**
 * The tile detail popup. Every KPI tile opens this <Modal> with its own slice —
 * four order lists (pack / active / delivered / awaiting) plus the live-listings
 * roster. Opening an order closes the popup first; the listings view instead
 * offers a jump to the Products tab. Closing returns to the untouched dashboard.
 */
function TileModal({
  view,
  onClose,
  toAccept,
  toPack,
  rejected,
  active,
  delivered,
  awaitingOrders,
  liveListings,
  onOpenOrder,
  onManageProducts,
}: {
  view: TileView | null;
  onClose: () => void;
  toAccept: Order[];
  toPack: Order[];
  rejected: Order[];
  active: Order[];
  delivered: Order[];
  awaitingOrders: Order[];
  liveListings: FarmerListing[];
  onOpenOrder: (o: Order) => void;
  onManageProducts: () => void;
}) {
  const { t } = useTranslation();
  const { acceptNote, rejectNote, visitNote } = useSellerOrderNotes();

  const rowList = (rows: Order[], icon: string, empty: string, note?: (o: Order) => ReactNode) =>
    rows.length === 0 ? (
      <EmptyState icon={icon}>{empty}</EmptyState>
    ) : (
      <div className="fm-recent__list">
        {rows.map((o) => (
          <FarmerOrderRow key={o.id} order={o} onOpen={onOpenOrder} note={note?.(o)} />
        ))}
      </div>
    );

  let title = '';
  let body: ReactNode = null;
  switch (view) {
    case 'accept':
      title = t('farmer.orders.tabAccept', 'To accept');
      body = rowList(
        toAccept,
        '📋',
        t('farmer.orders.emptyAccept', 'No new orders waiting for you.'),
        acceptNote,
      );
      break;
    case 'pack':
      title = t('farmer.home.pop.pack');
      body = rowList(toPack, '📦', t('farmer.home.pop.packEmpty'), visitNote);
      break;
    case 'rejected':
      title = t('farmer.orders.tabRejected', 'Rejected');
      body = rowList(
        rejected,
        '🚫',
        t('farmer.orders.emptyRejected', 'No rejected orders. 👍'),
        rejectNote,
      );
      break;
    case 'active':
      title = t('farmer.home.pop.active');
      body = rowList(active, '🚚', t('farmer.home.pop.activeEmpty'), visitNote);
      break;
    case 'delivered':
      title = t('farmer.home.pop.delivered');
      body = rowList(delivered, '✅', t('farmer.home.pop.deliveredEmpty'));
      break;
    case 'awaiting':
      title = t('farmer.home.pop.awaiting');
      body = rowList(awaitingOrders, '⏳', t('farmer.home.pop.awaitingEmpty'));
      break;
    case 'listings':
      title = t('farmer.home.pop.listings');
      body =
        liveListings.length === 0 ? (
          <EmptyState icon="🌱">{t('farmer.home.listings.empty')}</EmptyState>
        ) : (
          <>
            <div className="fm-recent__list">
              {liveListings.map((l) => {
                const name = l.product?.name || '—';
                return (
                  <div key={l.id} className="fm-listrow">
                    <span className="fm-listrow__emoji" aria-hidden="true">
                      {getProductEmoji(name)}
                    </span>
                    <span className="fm-listrow__name">{name}</span>
                    <span className="fm-listrow__price">
                      {fmtMoney(listingPriceRs(l))}
                      {l.product?.unit ? ` / ${l.product.unit}` : ''}
                    </span>
                  </div>
                );
              })}
            </div>
            <Button style={{ marginTop: 12 }} onClick={onManageProducts}>
              {t('farmer.home.pop.manage')}
            </Button>
          </>
        );
      break;
    default:
      break;
  }

  return (
    <Modal
      open={view !== null}
      title={title}
      onClose={onClose}
      closeLabel={t('common.close', 'Close')}
    >
      {body}
    </Modal>
  );
}
