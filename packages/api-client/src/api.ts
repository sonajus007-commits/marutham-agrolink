/* Typed API surface — endpoint names mirror frontend/js/api.js for an easy
 * mental map. Grows per-role as each role migrates. */
import { apiFetch, apiFetchBlob } from './client';
import { apiFetchOffline } from './offlineSync';
import { readThrough, cachePut, cacheGet, type CachedRead } from './readCache';
import type {
  LoginResponse,
  MeResponse,
  ScanResponse,
  EligibleAgentsResponse,
  DeliveryHubsResponse,
  FieldDashboardResponse,
  MyEmployeeResponse,
  User,
  OrderingWindowResponse,
  TopRatingsResponse,
  MyRatingsResponse,
  LocationsResponse,
  VillageSuggestionsResponse,
  HubsResponse,
  HubInchargesResponse,
  HubStaffResponse,
  CreateHubPayload,
  Hub,
  HubCondition,
  HubUpdate,
  MyHubResponse,
  PlaceOrderPayload,
  TrackResponse,
  ReturnRequestPayload,
  ReturnResponse,
  RateItemResponse,
  SubscriptionPlansResponse,
  SubscriptionPayResponse,
  ProfileChangeRequestResponse,
  MyChangeRequestsResponse,
  DashboardResponse,
  ExecutiveDashboardResponse,
  ExecutiveTrendMode,
  OperationsDashboardResponse,
  FinanceDashboardResponse,
  CategoryDashboardResponse,
  Expense,
  ExpenseCategory,
  ExpenseListResponse,
  AdminHeadDashboardResponse,
  HubDashboardResponse,
  AccountStatus,
  UserStatusHistoryEntry,
  Registration,
  ProfileChangeRequest,
  ProductPayload,
  ProductPriceInput,
  AdminReturnsResponse,
  AdminReturn,
  AdminListing,
  AdminPayoutsResponse,
  RunSettlementResponse,
  EmployeesResponse,
  Employee,
  EmployeeAuditResponse,
  EmployeePayload,
  RemoveEmployeeResponse,
  RestoreEmployeeResponse,
  CreateStaffBody,
  CreateStaffResponse,
  OtpSendResponse,
  RegisterPayload,
  RegisterResponse,
  UserAuditResponse,
  LoginHistoryResponse,
  SpendByCategory,
  FrequentItem,
  RolesResponse,
  NotificationsResponse,
  ProductRequest,
  ProductRequestStatus,
  ProductRequestsResponse,
  SupportTicket,
  SupportStatus,
  SupportTicketsResponse,
  WishlistResponse,
  MyAttendanceResponse,
  AttendanceListResponse,
  FarmerLite,
  FarmerVisit,
  FarmerVisitPurpose,
} from './types';
import type {
  Order,
  OrderDetail,
  Product,
  Offer,
  SellerGeo,
  Payout,
  FarmerListing,
  ListingReviewStatus,
} from '@marutham/lib';
import { rupeesToPaise } from '@marutham/lib';

/**
 * A listing as the seller's form holds it: price in RUPEES, as typed.
 *
 * convertMoney() converts paise → rupees on responses and nothing converts back
 * on requests, so `farmer_price` read from a GET and posted straight back would
 * be 100x wrong. The conversion happens once, here, and nowhere else.
 */
export interface ListingPayload {
  product_id?: string;
  /** Rupees. Converted to paise before it leaves. */
  farmer_price?: number;
  qty_available?: number;
  time_available?: string;
  cutoff_ts?: string;
  bulk_qty?: number | null;
  bulk_disc_pct?: number | null;
  qty_type?: 'MOQ' | 'SPQ' | null;
  qty_value?: number | null;
  images?: string[];
  listed?: boolean;
  confirmed?: boolean;
}

function toListingBody(draft: Partial<ListingPayload>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...draft };
  if (draft.farmer_price !== undefined) body.farmer_price = rupeesToPaise(draft.farmer_price);
  return body;
}

/* Every scan-to-advance action — VCO verify, hub dispatch, delivery — is the same
 * POST /orders/:id/scan; only the body differs. */
/** One line a VCO verified at collection — the weighed quantity. The server refuses
 *  a verify unless every line of the order carries `verified_qty`. `quality` is the
 *  retired per-line grade, still accepted from older app builds. */
/** The VCO's one optional, advisory rating of how a parcel was packed. */
export type PackingQuality = 'good' | 'fair' | 'poor';

export interface VerifyItem {
  id: string;
  verified_qty?: number | null;
  quality?: 'good' | 'fair' | 'poor' | 'rejected';
  note?: string;
  /** Refuse this line at collection: it comes off the order. Sent instead of a weight.
   *  Refusing every line cancels the order. */
  reject_reason?: CollectionRejectReason;
}

/* Why produce is refused at collection. Codes match REJECT_REASONS in backend
 * utils/collectionReject.js. */
export const COLLECTION_REJECT_REASONS = [
  'spoiled',
  'poor_quality',
  'wrong_item',
  'not_available',
] as const;
export type CollectionRejectReason = (typeof COLLECTION_REJECT_REASONS)[number];

/* Why a collection visit came back empty. Codes match NOT_READY_REASONS, same file. */
export const COLLECTION_FAILURE_REASONS = ['seller_absent', 'not_packed', 'other'] as const;
export type CollectionFailureReason = (typeof COLLECTION_FAILURE_REASONS)[number];

function scanBody(o: {
  route?: string;
  agentId?: string;
  collectionAgentId?: string;
  deliveryHubId?: string;
  coords?: { lat: number; lng: number };
  deliveryCode?: string;
  items?: VerifyItem[];
  packingQuality?: PackingQuality;
  proofPhoto?: string;
  proofPhotos?: string[];
  fromStage?: number;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (o.route) body.route = o.route;
  if (o.agentId) body.agent_id = o.agentId;
  if (o.collectionAgentId) body.collection_agent_id = o.collectionAgentId;
  if (o.deliveryHubId) body.delivery_hub_id = o.deliveryHubId;
  if (o.coords) {
    body.lat = o.coords.lat;
    body.lng = o.coords.lng;
  }
  // The soft delivery OTP the customer reads to the agent. Optional: a blank code
  // still delivers (server records it unverified), only a wrong one is refused.
  if (o.deliveryCode) body.delivery_code = o.deliveryCode;
  // Per-line VCO verification (received qty + quality). Optional and additive.
  if (o.items && o.items.length) body.items = o.items;
  // The VCO's optional packing rating — advisory only (migration 066).
  if (o.packingQuality) body.packing_quality = o.packingQuality;
  // Optional field proof photo(s) (downscaled JPEG data URIs, up to 3). Never block the scan.
  if (o.proofPhoto) body.proof_photo = o.proofPhoto;
  if (o.proofPhotos && o.proofPhotos.length) body.proof_photos = o.proofPhotos;
  if (o.fromStage !== undefined) body.from_stage = o.fromStage;
  return body;
}

/**
 * A scan that survives a dead zone: sent now if there is signal, parked and replayed
 * on reconnect if there is not.
 *
 * `fromStage` is REQUIRED here, unlike on the online-only scanOrder. A scan advances
 * an order one step from wherever it currently is, so a write that sits in the queue
 * and replays after the order has moved would perform a DIFFERENT transition than the
 * one the user asked for. from_stage makes the server refuse that (409), and the
 * queue drops a 4xx rather than retrying it.
 *
 * Dedup is keep-first on (order, stage): a double-tap while offline collapses to one
 * write, while two genuinely different transitions queued offline — verify at stage 1,
 * then pick-up at stage 2 — keep separate entries and replay oldest-first, each one
 * asserting the stage the last left behind.
 */
function queuedScan(
  id: string,
  fromStage: number,
  rest: {
    route?: string;
    agentId?: string;
    collectionAgentId?: string;
    deliveryHubId?: string;
    coords?: { lat: number; lng: number };
    deliveryCode?: string;
    items?: VerifyItem[];
    packingQuality?: PackingQuality;
    proofPhoto?: string;
    proofPhotos?: string[];
  } = {},
): Promise<ScanResponse> {
  // The body is built HERE rather than by the caller, so a queued scan cannot be
  // keyed by a stage it forgot to actually assert — that would park an unguarded
  // write and put the stale-replay bug straight back.
  return apiFetchOffline<ScanResponse>(
    'POST',
    '/orders/' + id + '/scan',
    scanBody({ ...rest, fromStage }),
    { key: `scan-${id}-${fromStage}` },
  );
}

/* Canonical failed-delivery reasons — the single source shared by the field picker
 * and the server's allow-list. Codes must match backend/routes/delivery.js. */
export const DELIVERY_FAILURE_REASONS = [
  'customer_unreachable',
  'customer_absent',
  'address_incorrect',
  'customer_refused',
  'rescheduled',
  'other',
] as const;
export type DeliveryFailureReason = (typeof DELIVERY_FAILURE_REASONS)[number];
export interface DeliveryFailedResponse {
  ok: boolean;
  message?: string;
  attempts?: number;
  reason?: string;
}

/** One stored field proof photo (migration 060). `image` is a JPEG data URI. */
export interface OrderProof {
  id: string;
  /** 'hub' is the hub's arrival photo, sent to staff only. */
  kind: 'delivery' | 'verify' | 'hub';
  image: string;
  lat?: number | null;
  lng?: number | null;
  created_at: string;
}
export interface OrderProofsResponse {
  proofs: OrderProof[];
}

/** What hub staff record when a parcel comes in. */
export interface HubArrivalCheck {
  items: number;
  condition: HubCondition;
  note?: string;
  photo?: string;
  coords?: { lat: number; lng: number };
}

export const api = {
  // ── Auth ──
  login(phone: string, password: string): Promise<LoginResponse> {
    return apiFetch<LoginResponse>('POST', '/auth/login', { phone, password }, false);
  },
  me(): Promise<MeResponse> {
    return apiFetch<MeResponse>('GET', '/auth/me');
  },
  /** Create an account. No session yet — consumers sign in after, sellers wait for approval. */
  register(payload: RegisterPayload): Promise<RegisterResponse> {
    return apiFetch<RegisterResponse>('POST', '/auth/register', payload, false);
  },
  /** Replace a temporary, expired or locked password by proving the current one. Needs
   *  no SMS, so a new staffer or a 90-day expiry never depends on an OTP arriving. */
  setPassword(
    phone: string,
    current_password: string,
    new_password: string,
  ): Promise<{ message: string }> {
    return apiFetch('POST', '/auth/set-password', { phone, current_password, new_password }, false);
  },
  /** Send a one-time code to a registered phone (for OTP login or reset). */
  sendOtp(phone: string): Promise<OtpSendResponse> {
    return apiFetch<OtpSendResponse>('POST', '/auth/send-otp', { phone }, false);
  },
  /** OTP login — returns a session just like password login. */
  verifyOtp(phone: string, otp: string): Promise<LoginResponse> {
    return apiFetch<LoginResponse>('POST', '/auth/verify-otp', { phone, otp }, false);
  },
  /** Forgot-password: reset using a code from sendOtp. */
  resetPassword(phone: string, otp: string, new_password: string): Promise<{ message: string }> {
    return apiFetch('POST', '/auth/reset-password', { phone, otp, new_password }, false);
  },
  patchMe(data: Record<string, unknown>): Promise<{ user: User }> {
    return apiFetch<{ user: User }>('PATCH', '/auth/me', data);
  },
  /** A farmer sets their own public-profile consent + bio + photo (migration 050).
   *  Farmer role only; the server validates and gates it. */
  setPublicProfile(data: {
    public_profile?: boolean;
    public_bio?: string | null;
    public_photo_url?: string | null;
  }): Promise<{ public_profile: boolean }> {
    return apiFetch<{ public_profile: boolean }>('PATCH', '/farmers/me/public-profile', data);
  },
  /** Provision the login account for an approved, active employee. Admin-only; the
   *  server derives the login role from the employee's designation and enforces which
   *  roles the caller may create. */
  createStaff(body: CreateStaffBody): Promise<CreateStaffResponse> {
    return apiFetch<CreateStaffResponse>('POST', '/auth/create-staff', body);
  },
  changePassword(current_password: string, new_password: string): Promise<{ message: string }> {
    return apiFetch('POST', '/auth/change-password', { current_password, new_password });
  },

  /* Sensitive seller fields (bank/GST/business) — submitted as a change request
   * for Head Office review, never written straight to the record. The server
   * 409s if a pending request already exists. See getMyChangeRequest for status. */
  profileChangeRequest(data: Record<string, string>): Promise<ProfileChangeRequestResponse> {
    return apiFetch<ProfileChangeRequestResponse>('POST', '/auth/profile-change-request', data);
  },
  getMyChangeRequest(): Promise<MyChangeRequestsResponse> {
    return apiFetch<MyChangeRequestsResponse>('GET', '/auth/my-change-request');
  },

  // ── Orders ──
  getOrders(params?: Record<string, string>): Promise<{ orders: Order[] }> {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return apiFetch<{ orders: Order[] }>('GET', '/orders' + qs);
  },
  getOrder(id: string): Promise<OrderDetail> {
    return apiFetch<OrderDetail>('GET', '/orders/' + id);
  },
  /** Field screens: the work list, falling back to the last saved copy when the
   *  network is unreachable (`savedAt` says how old it is). */
  getOrdersCached(): Promise<CachedRead<{ orders: Order[] }>> {
    return readThrough('orders', () => apiFetch<{ orders: Order[] }>('GET', '/orders'));
  },
  /** Field sheets: one order's detail, with the same saved-copy fallback, so
   *  Verify and Deliver still open in a dead zone. */
  getOrderCached(id: string): Promise<CachedRead<OrderDetail>> {
    return readThrough('order:' + id, () => apiFetch<OrderDetail>('GET', '/orders/' + id));
  },
  /** Save order details fetched in the background, so a sheet opens offline even
   *  for a parcel the agent never opened while they had signal. Skips an order
   *  whose saved copy is already at the same status and stage. */
  async prefetchOrders(orders: Order[]): Promise<void> {
    for (const o of orders) {
      const saved = cacheGet<OrderDetail>('order:' + o.id);
      // The contacts can change with no status change (another agent or VCO named).
      const same = (a: unknown, b: unknown) =>
        JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      if (
        saved &&
        saved.data.order?.status === o.status &&
        saved.data.order?.stage === o.stage &&
        same(saved.data.order?.contacts, o.contacts)
      )
        continue;
      try {
        cachePut('order:' + o.id, await apiFetch<OrderDetail>('GET', '/orders/' + o.id));
      } catch {
        return; // network gone or server unhappy: stop, the next poll tries again
      }
    }
  },
  /**
   * This month's item spend grouped by product category, for the buyer
   * dashboard's Total-Spent popup. `amount` is a rupee string (the API converts
   * from paise), ranked highest-first by the backend.
   */
  getSpendByCategory(): Promise<{ categories: SpendByCategory[] }> {
    return apiFetch<{ categories: SpendByCategory[] }>('GET', '/orders/spend-by-category');
  },
  /**
   * Products this buyer has ordered on 2+ separate orders — the "Buy Again"
   * candidates, ranked most-ordered first. Carries only the tally; the caller
   * filters to what's buyable in its district today and re-prices at today's rate.
   */
  getFrequentItems(): Promise<{ items: FrequentItem[] }> {
    return apiFetch<{ items: FrequentItem[] }>('GET', '/orders/frequent-items');
  },
  /** Live agent + ETA. Separate from getOrder so it can be polled cheaply. */
  trackOrder(id: string): Promise<TrackResponse> {
    return apiFetch<TrackResponse>('GET', '/orders/' + id + '/track');
  },
  /** The order's PDF invoice as a Blob (the caller triggers the browser download). */
  getInvoice(id: string): Promise<Blob> {
    return apiFetchBlob('/orders/' + id + '/invoice.pdf');
  },
  /** The order's full HTML invoice as a Blob (one A4 page per seller + a platform
   *  charges page). The caller opens it in a new tab where it can be printed/saved. */
  getInvoiceHtml(id: string): Promise<Blob> {
    return apiFetchBlob('/orders/' + id + '/invoice');
  },
  cancelOrder(id: string, reason?: string): Promise<{ message?: string }> {
    return apiFetch('POST', '/orders/' + id + '/cancel', { cancel_reason: reason || null });
  },
  requestReturn(orderId: string, data: ReturnRequestPayload): Promise<ReturnResponse> {
    return apiFetch<ReturnResponse>('POST', '/orders/' + orderId + '/return', data);
  },
  rateItem(orderId: string, itemId: string, rating_value: number): Promise<RateItemResponse> {
    return apiFetch<RateItemResponse>('POST', `/orders/${orderId}/items/${itemId}/rate`, {
      rating_value,
    });
  },
  /** Advance an order one step (scan-to-advance). Accepts an id or an order code.
   *  `coords` is optional proof-of-delivery location, stored only when this scan
   *  completes delivery (see backend/routes/delivery.js).
   *  `fromStage` is the stage the caller believes the order is at; the server refuses
   *  (409) if it has moved. Optional because a QR scan knows only the code — the
   *  scanner has not read the order and has no stage to assert. */
  scanOrder(
    idOrCode: string,
    routeHint?: string,
    coords?: { lat: number; lng: number },
    fromStage?: number,
  ): Promise<ScanResponse> {
    return apiFetch<ScanResponse>(
      'POST',
      '/orders/' + idOrCode + '/scan',
      scanBody({ route: routeHint, coords, fromStage }),
    );
  },
  /** Hub check-in: In Transit → At Hub, with the arrival check. The server wants a photo
   *  when the count is off or the condition is not good. */
  checkInAtHub(
    id: string,
    fromStage: number | undefined,
    check: HubArrivalCheck,
  ): Promise<ScanResponse> {
    const { items, condition, note, photo, coords } = check;
    return apiFetch<ScanResponse>('POST', '/orders/' + id + '/scan', {
      ...scanBody({ proofPhoto: photo, coords, fromStage }),
      hub_check: { items, condition, note },
    });
  },
  /** Take a parcel in at a hub it only passes through; the last hub uses checkInAtHub. */
  receiveAtStop(
    id: string,
    hubId: string,
    check: HubArrivalCheck,
  ): Promise<{ ok: boolean; message?: string }> {
    const { items, condition, note, photo, coords } = check;
    return apiFetch('POST', '/orders/' + id + '/hub-stop', {
      hub_id: hubId,
      hub_check: { items, condition, note },
      proof_photo: photo,
      lat: coords?.lat,
      lng: coords?.lng,
    });
  },
  /** Where the hub holding a parcel can send it: its last hub first. */
  getNextHubs(id: string): Promise<{
    hubs: { id: string; name: string; district: string | null; hub_type: string }[];
  }> {
    return apiFetch('GET', '/orders/' + id + '/next-hubs');
  },
  sendFromHub(id: string, hubId: string): Promise<{ ok: boolean; message?: string }> {
    return apiFetch('POST', '/orders/' + id + '/hub-depart', { hub_id: hubId });
  },
  /** VCO verify: sets route + assigns collection agent (same /scan endpoint).
   *  `coords` is the VCO's location at verification (stored as verified_lat/lng).
   *  Offline-capable — VCOs verify at collection points with no signal. */
  verifyOrderOffline(
    id: string,
    fromStage: number,
    data: {
      route?: string;
      /** Direct route: the delivery agent (must accept within the window). */
      agent_id?: string;
      /** Hub route: the agent carrying it VCO → hub (must accept within the window). */
      collection_agent_id?: string;
      /** Destination hub for a via-hub order (from getDeliveryHubs); ignored direct. */
      delivery_hub_id?: string;
      coords?: { lat: number; lng: number };
      /** The weighed quantity of EVERY line — the server refuses a verify without. */
      items?: VerifyItem[];
      /** Optional packing rating, a suggestion only. */
      packing_quality?: PackingQuality;
      /** Optional collection proof photos (downscaled JPEG data URIs), up to 3. */
      proof_photos?: string[];
    },
  ): Promise<ScanResponse> {
    const {
      coords,
      route,
      agent_id,
      collection_agent_id,
      delivery_hub_id,
      items,
      packing_quality,
      proof_photos,
    } = data || {};
    return queuedScan(id, fromStage, {
      route,
      agentId: agent_id,
      collectionAgentId: collection_agent_id,
      deliveryHubId: delivery_hub_id,
      coords,
      items,
      packingQuality: packing_quality,
      proofPhotos: proof_photos,
    });
  },
  /* Name the last-mile Delivery Agent on an order sitting At Hub.
   * NOT a scan and NOT a status change — POST /assign only writes the agent
   * fields. The parcel moves when that agent scans it themselves (At Hub →
   * Picked Up), so the hub records the handover and the agent confirms it.
   * Online-only: a hub has signal, and there is no stage to assert. */
  /** `force` overrides the server's region check (an out-of-region agent). It is
   *  honoured only for senior admins and always logged in the order timeline. */
  assignAgent(
    id: string,
    agentId: string,
    force = false,
  ): Promise<{ message?: string; override?: boolean; leg?: 'agent' | 'collection' }> {
    return apiFetch('POST', '/orders/' + id + '/assign', { agent_id: agentId, force });
  },
  /** The named agent accepts or declines a pending job (15-min window). */
  respondToJob(
    id: string,
    accept: boolean,
    reason?: string,
  ): Promise<{ message?: string; leg?: 'agent' | 'collection' }> {
    return apiFetch('POST', '/orders/' + id + '/agent-response', { accept, reason });
  },
  /** The agent hands back a job they accepted but have not collected. Online-only: the
   *  assigner has to hear about it now, not when signal returns. */
  releaseJob(
    id: string,
    reason: string,
    note?: string,
  ): Promise<{ message?: string; leg?: 'agent' | 'collection' }> {
    return apiFetch('POST', '/orders/' + id + '/release', { reason, note });
  },
  /** A plain one-step scan (pick up, collect from hub, out for delivery) that
   *  survives no signal. Same guard as every queued scan: it asserts the stage the
   *  agent was looking at, so a late replay cannot do a different step. */
  scanOffline(id: string, fromStage: number): Promise<ScanResponse> {
    return queuedScan(id, fromStage);
  },
  /** Proof-of-delivery scan, offline-capable: the agent is at a doorstep, which is
   *  exactly where signal dies. `coords` is the delivery fix (geofenced server-side). */
  deliverOffline(
    id: string,
    fromStage: number,
    coords?: { lat: number; lng: number },
    deliveryCode?: string,
    proofPhoto?: string,
  ): Promise<ScanResponse> {
    return queuedScan(id, fromStage, { coords, deliveryCode, proofPhoto });
  },
  /** The field proof photos stored for an order (migration 060). On-demand only. */
  getOrderProofs(id: string): Promise<OrderProofsResponse> {
    return apiFetch<OrderProofsResponse>('GET', '/orders/' + id + '/proofs');
  },
  /** The VCO came to collect a Packed parcel and left without it. The order stays Packed;
   *  the seller is told. Offline-capable. `attempts` is the visit count on screen: it keys
   *  the queue, so a double tap is one visit and a later visit is its own. */
  reportCollectionFailedOffline(
    id: string,
    fromStage: number,
    attempts: number,
    data: {
      reason: CollectionFailureReason;
      note?: string;
      coords?: { lat: number; lng: number };
    },
  ): Promise<{ ok: boolean; attempts?: number }> {
    const { reason, note, coords } = data;
    return apiFetchOffline(
      'POST',
      '/orders/' + id + '/collection-failed',
      { from_stage: fromStage, reason, note, lat: coords?.lat, lng: coords?.lng },
      { key: `nocollect-${id}-${attempts}` },
    );
  },
  /** Tell the sellers of these parcels when the VCO will come; null takes it back. */
  setCollectionVisit(
    orderIds: string[],
    window: { from: string; to: string } | null,
  ): Promise<{ ok: boolean; saved: number; sellers_told: number }> {
    return apiFetch('POST', '/orders/collection-visit', {
      order_ids: orderIds,
      from: window?.from ?? null,
      to: window?.to ?? null,
    });
  },
  /** Report a delivery that could NOT be completed at the door. Does NOT advance the
   *  order — it records an attempt (count + reason + timeline) and notifies the buyer,
   *  leaving the parcel Out for Delivery for a retry. Offline-capable for the same
   *  reason as deliver: a doorstep is where signal dies. `fromStage` guards a late
   *  replay (the server 409s if the order has since moved). */
  reportDeliveryFailedOffline(
    id: string,
    fromStage: number,
    reason: DeliveryFailureReason,
    note?: string,
    coords?: { lat: number; lng: number },
  ): Promise<DeliveryFailedResponse> {
    const body: Record<string, unknown> = { from_stage: fromStage, reason };
    if (note) body.note = note;
    if (coords) {
      body.lat = coords.lat;
      body.lng = coords.lng;
    }
    return apiFetchOffline<DeliveryFailedResponse>(
      'POST',
      '/orders/' + id + '/delivery-failed',
      body,
      { key: `fail-${id}-${fromStage}` },
    );
  },
  /** `from` = the caller's own fix (the VCO at verify) to measure distance from. */
  getEligibleAgents(
    id: string,
    leg?: string,
    from?: { lat: number; lng: number } | null,
  ): Promise<EligibleAgentsResponse> {
    const qs = new URLSearchParams();
    if (leg) qs.set('leg', leg);
    if (from) {
      qs.set('lat', String(from.lat));
      qs.set('lng', String(from.lng));
    }
    const q = qs.toString();
    return apiFetch<EligibleAgentsResponse>(
      'GET',
      '/orders/' + id + '/eligible-agents' + (q ? '?' + q : ''),
    );
  },
  /** Candidate destination hubs for a via-hub order, with a deterministic suggestion
   *  (the consumer's taluk hub, else nearest). The VCO picks one at verify. */
  getDeliveryHubs(id: string): Promise<DeliveryHubsResponse> {
    return apiFetch<DeliveryHubsResponse>('GET', '/orders/' + id + '/delivery-hubs');
  },
  setRoute(id: string, route: string): Promise<{ message?: string }> {
    return apiFetch('PATCH', '/orders/' + id + '/route', { route });
  },
  /** Seller accepts an order they can fulfil (Order Received → Order Accepted). The
   *  server enforces farmer-role, the current status, and the acceptance deadline
   *  (POST /orders/:id/accept) — a late accept is refused (409). */
  acceptOrder(id: string): Promise<ScanResponse> {
    return apiFetch<ScanResponse>('POST', '/orders/' + id + '/accept');
  },
  /** Seller declines an order they cannot fulfil (Order Received/Accepted → Cancelled),
   *  refunding the customer and counting against reliability (POST /orders/:id/decline). */
  declineOrder(
    id: string,
    reason?: string,
  ): Promise<{ message?: string; refund?: { amount_paise: number; to: string } }> {
    return apiFetch('POST', '/orders/' + id + '/decline', reason ? { reason } : undefined);
  },
  /** Seller declines some of their lines and accepts the rest (Partially Accepted).
   *  Declining every line is a whole-order decline (`declined: 'all'`). */
  declineOrderItems(
    id: string,
    itemIds: string[],
    reason?: string,
  ): Promise<{
    message?: string;
    declined?: 'all' | string[];
    partially_accepted?: boolean;
    refund?: { amount_paise: number; to: string };
  }> {
    return apiFetch('POST', '/orders/' + id + '/decline-items', {
      item_ids: itemIds,
      ...(reason ? { reason } : {}),
    });
  },
  /** Farmer marks their own order Packed (Order Accepted → Packed). The server
   *  enforces farmer-role + the current status + "you have items in this order" (POST
   *  /orders/:id/pack). Online-only: unlike the field scans, packing happens at
   *  the farm where the seller has signal. */
  markPackaged(id: string): Promise<ScanResponse> {
    return apiFetch<ScanResponse>('POST', '/orders/' + id + '/pack');
  },
  /** Consumer confirms receipt of an Out-for-Delivery order → Delivered, which
   *  unlocks rating (POST /orders/:id/confirm-received). Consumer-only + owner-only
   *  + Out-for-Delivery-only server-side. */
  confirmReceived(id: string): Promise<ScanResponse> {
    return apiFetch<ScanResponse>('POST', '/orders/' + id + '/confirm-received');
  },
  /** Senior-admin manual override: set an order to ANY status on its route —
   *  forward, backward, or a jump (POST /orders/:id/status). Distinct from a scan
   *  or /advance, which only step one stage forward. The server gates the role,
   *  requires the reason and validates the status against the order's route. */
  setOrderStatus(id: string, status: string, reason: string): Promise<ScanResponse> {
    return apiFetch<ScanResponse>('POST', '/orders/' + id + '/status', { status, reason });
  },
  /** Admin recovery: set a temporary password. The person chooses their own at next
   *  sign-in. */
  resetUserPassword(id: string, temp_password: string): Promise<{ message: string }> {
    return apiFetch('POST', '/users/' + id + '/reset-password', { temp_password });
  },

  // ── Consumer storefront ──
  getProducts(params?: Record<string, string>): Promise<{ products: Product[] }> {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return apiFetch<{ products: Product[] }>('GET', '/products' + qs);
  },
  /** A district's live offers. With the buyer's pin, each carries `distance_km`. */
  getDistrictListings(
    district: string,
    pin?: { lat: number; lng: number } | null,
  ): Promise<{ by_product: Record<string, Offer[]> }> {
    const qs = new URLSearchParams({ district });
    if (pin) {
      qs.set('lat', String(pin.lat));
      qs.set('lng', String(pin.lng));
    }
    return apiFetch('GET', '/listings?' + qs.toString());
  },
  /** Per-seller distance facts for pricing the cart's delivery like POST /orders does. */
  getDeliveryQuote(
    farmerIds: string[],
    deliveryAddress: Record<string, unknown> | null,
  ): Promise<{ sellers: SellerGeo[]; has_pin: boolean }> {
    return apiFetch('POST', '/orders/delivery-quote', {
      farmer_ids: farmerIds,
      delivery_address: deliveryAddress,
    });
  },
  getListings(params?: Record<string, string>): Promise<{ listings: Offer[] }> {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return apiFetch<{ listings: Offer[] }>('GET', '/listings' + qs);
  },
  getOrderingWindow(): Promise<OrderingWindowResponse> {
    return apiFetch<OrderingWindowResponse>('GET', '/config/ordering-window', undefined, false);
  },
  getTopRatings(): Promise<TopRatingsResponse> {
    return apiFetch<TopRatingsResponse>('GET', '/ratings/top');
  },
  /** The signed-in seller's own customer-ratings summary. */
  getMyRatings(): Promise<MyRatingsResponse> {
    return apiFetch<MyRatingsResponse>('GET', '/ratings/mine');
  },
  getLocations(): Promise<LocationsResponse> {
    return apiFetch<LocationsResponse>('GET', '/locations', undefined, false);
  },
  /** Learned autocomplete: localities already entered in this taluk (no auth —
   *  used pre-login on the registration form). */
  villageSuggestions(
    state: string,
    district: string,
    taluk: string,
  ): Promise<VillageSuggestionsResponse> {
    const qs = new URLSearchParams({ state, district, taluk });
    return apiFetch<VillageSuggestionsResponse>(
      'GET',
      `/locations/villages?${qs}`,
      undefined,
      false,
    );
  },
  /** The hubs in one district (its main hub + every taluk hub). */
  getHubs(district: string, state?: string | null): Promise<HubsResponse> {
    const qs = new URLSearchParams({ district });
    if (state) qs.set('state', state);
    return apiFetch<HubsResponse>('GET', `/hubs?${qs.toString()}`);
  },
  /** The Hub Incharge staff a hub in this district can be assigned to. */
  getHubIncharges(district: string, state?: string | null): Promise<HubInchargesResponse> {
    const qs = new URLSearchParams({ district });
    if (state) qs.set('state', state);
    return apiFetch<HubInchargesResponse>('GET', `/hubs/incharges?${qs.toString()}`);
  },
  /** Staff of a given role (Hub Manager / District Manager / Hub Incharge) a hub in
   *  this district can be assigned to. */
  getHubStaff(role: string, district: string, state?: string | null): Promise<HubStaffResponse> {
    const qs = new URLSearchParams({ role, district });
    if (state) qs.set('state', state);
    return apiFetch<HubStaffResponse>('GET', `/hubs/staff?${qs.toString()}`);
  },
  /** Admin creates a taluk hub for a chosen taluk. */
  createHub(payload: CreateHubPayload): Promise<{ hub: Hub }> {
    return apiFetch<{ hub: Hub }>('POST', '/hubs', payload);
  },
  /** Edit a hub — name, geo, active flag, responsible Hub Manager / Hub Incharge. */
  updateHub(id: string, data: HubUpdate): Promise<{ hub: Hub }> {
    return apiFetch<{ hub: Hub }>('PATCH', `/hubs/${id}`, data);
  },
  /** The caller's own assigned hub (their office) — VCO / DA / Incharge / Manager. */
  getMyHub(): Promise<MyHubResponse> {
    return apiFetch<MyHubResponse>('GET', '/hubs/mine');
  },
  placeOrder(payload: PlaceOrderPayload): Promise<{ order: Order }> {
    return apiFetch<{ order: Order }>('POST', '/orders', payload);
  },

  // ── Seller: listings ──
  /** A farmer's own listings, with the product joined. */
  getMyListings(): Promise<{ listings: FarmerListing[] }> {
    return apiFetch<{ listings: FarmerListing[] }>('GET', '/listings');
  },
  createListing(draft: ListingPayload): Promise<{ listing: FarmerListing }> {
    return apiFetch('POST', '/listings', toListingBody(draft));
  },
  updateListing(id: string, draft: Partial<ListingPayload>): Promise<{ listing: FarmerListing }> {
    return apiFetch('PATCH', '/listings/' + id, toListingBody(draft));
  },
  /** Flip confirmed/listed without touching price or stock. */
  setListingFlags(
    id: string,
    flags: { confirmed?: boolean; listed?: boolean },
  ): Promise<{ listing: FarmerListing }> {
    return apiFetch('PATCH', '/listings/' + id, flags);
  },
  deleteListing(id: string): Promise<{ message: string }> {
    return apiFetch('DELETE', '/listings/' + id);
  },

  // ── Admin: listing approvals ──
  /** Seller product requests in ONE state. The endpoint has no "all" mode — it is
   *  a hard `.eq('listing_status', …)` — so a caller wanting every listing must
   *  ask for each status and merge (see ListingsPage), exactly as the change-
   *  requests screen does. */
  getAdminListings(status: ListingReviewStatus): Promise<{ listings: AdminListing[] }> {
    return apiFetch<{ listings: AdminListing[] }>(
      'GET',
      '/listings/admin/pending?status=' + encodeURIComponent(status),
    );
  },
  /** Approve (`active`), refuse (`rejected`), or pull back for review (`pending`).
   *
   *  NOT a silent write: the seller is emailed and texted either way
   *  (notifyProductApproved / notifyProductRejected). Do not call speculatively.
   *
   *  `reason` is REQUIRED when rejecting and the server 400s without it — the seller
   *  is shown it, and a refusal with no reason gives them nothing to fix. It is
   *  ignored for the other statuses, which CLEAR any stored reason. */
  setListingStatus(
    id: string,
    status: ListingReviewStatus,
    reason?: string,
  ): Promise<{ message: string; listing: AdminListing }> {
    return apiFetch('PATCH', '/listings/' + id + '/status', {
      status,
      ...(status === 'rejected' ? { rejection_reason: reason ?? '' } : {}),
    });
  },

  // ── Seller: earnings + subscription ──
  /** Farmers see only their own payouts (scoped server-side). */
  getPayouts(): Promise<{ payouts: Payout[] }> {
    return apiFetch<{ payouts: Payout[] }>('GET', '/payouts');
  },
  getSubscriptionPlans(): Promise<SubscriptionPlansResponse> {
    return apiFetch<SubscriptionPlansResponse>('GET', '/subscription/plans');
  },
  /** Only the plan name is sent — the server prices it, and never trusts a client amount. */
  paySubscription(plan: string): Promise<SubscriptionPayResponse> {
    return apiFetch<SubscriptionPayResponse>('POST', '/subscription/pay', { plan });
  },

  // ── Dashboards ──
  /** The admin Overview — role-scoped server-side from the caller's admin_role.
   *  Broad (unscoped) roles may drill down by state/district; the server ignores
   *  these params for a geo-locked role. */
  getDashboard(params?: { state?: string; district?: string }): Promise<DashboardResponse> {
    const qs = new URLSearchParams();
    if (params?.state) qs.set('state', params.state);
    if (params?.district) qs.set('district', params.district);
    const q = qs.toString();
    return apiFetch<DashboardResponse>('GET', `/dashboard${q ? `?${q}` : ''}`);
  },
  getFieldDashboard(): Promise<FieldDashboardResponse> {
    return apiFetch<FieldDashboardResponse>('GET', '/dashboard/field');
  },
  /** Company-wide business overview. 403s for anyone outside EXECUTIVE_ROLES.
   *  Every money value comes back in RUPEES already — see ExecutiveDashboardResponse. */
  getExecutiveDashboard(
    trend: ExecutiveTrendMode = 'monthly',
    params?: { state?: string; district?: string },
  ): Promise<ExecutiveDashboardResponse> {
    const qs = new URLSearchParams({ trend });
    if (params?.state) qs.set('state', params.state);
    if (params?.district) qs.set('district', params.district);
    return apiFetch<ExecutiveDashboardResponse>('GET', `/dashboard/executive?${qs.toString()}`);
  },
  /** District/region-scoped operations dashboard. 403s outside the OPS_* roles.
   *  The SERVER picks the scope from the caller — there is no scope parameter to
   *  pass, and none to tamper with. Money comes back in RUPEES already. */
  getOperationsDashboard(params?: {
    state?: string;
    district?: string;
  }): Promise<OperationsDashboardResponse> {
    const qs = new URLSearchParams();
    if (params?.state) qs.set('state', params.state);
    if (params?.district) qs.set('district', params.district);
    const q = qs.toString();
    return apiFetch<OperationsDashboardResponse>('GET', `/dashboard/operations${q ? `?${q}` : ''}`);
  },
  /** The Finance role home — company-wide platform money movement (real figures,
   *  not a P&L). 403s unless the caller has the `finance` dashboard flag. */
  getFinanceDashboard(): Promise<FinanceDashboardResponse> {
    return apiFetch<FinanceDashboardResponse>('GET', '/dashboard/finance');
  },
  /** The Category role home — catalogue size + review queues. 403s unless the caller
   *  has the `category` dashboard flag. */
  getCategoryDashboard(): Promise<CategoryDashboardResponse> {
    return apiFetch<CategoryDashboardResponse>('GET', '/dashboard/category');
  },

  // ── Operating-expense ledger (migration 062) ──
  /** The month's expenses + summary (payments:view). ?month=YYYY-MM defaults to now. */
  getExpenses(month?: string): Promise<ExpenseListResponse> {
    return apiFetch<ExpenseListResponse>('GET', '/expenses' + (month ? `?month=${month}` : ''));
  },
  /** Record an expense (payments:create). `amount` is in RUPEES. */
  logExpense(body: {
    category: ExpenseCategory;
    amount: number;
    /** Recoverable input GST inside `amount` (rupees) — nets the GST liability. */
    gst_amount?: number;
    incurred_on?: string;
    vendor?: string;
    note?: string;
  }): Promise<{ expense: Expense }> {
    return apiFetch<{ expense: Expense }>('POST', '/expenses', body);
  },
  /** Delete a mistaken expense (payments:delete). */
  deleteExpense(id: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>('DELETE', `/expenses/${id}`);
  },
  /** The Head Office control panel — employees, approvals, staff, audit activity.
   *  403s outside ADMINHEAD_ROLES (Head Office / Technical Admin / HR Admin / HR
   *  Manager). Company-wide, so there is no scope to pass. Returns no money. */
  getAdminHeadDashboard(params?: {
    state?: string;
    district?: string;
  }): Promise<AdminHeadDashboardResponse> {
    const qs = new URLSearchParams();
    if (params?.state) qs.set('state', params.state);
    if (params?.district) qs.set('district', params.district);
    const q = qs.toString();
    return apiFetch<AdminHeadDashboardResponse>('GET', `/dashboard/adminhead${q ? `?${q}` : ''}`);
  },
  /** Per-hub order in/out attribution. 403s outside Hub Manager / District Manager
   *  / Admin. Scope is picked SERVER-SIDE from the caller (a Hub Manager sees their
   *  own hub); Admin may preview a district via `district`. Money comes back in
   *  RUPEES already. */
  getHubDashboard(params?: { district?: string }): Promise<HubDashboardResponse> {
    const qs = new URLSearchParams();
    if (params?.district) qs.set('district', params.district);
    const q = qs.toString();
    return apiFetch<HubDashboardResponse>('GET', `/dashboard/hub${q ? `?${q}` : ''}`);
  },

  // ── Admin: users ──
  /** Role-scoped by the server. Filters: role, admin_role, district. */
  getUsers(params?: Record<string, string>): Promise<{ users: User[] }> {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return apiFetch<{ users: User[] }>('GET', '/users' + qs);
  },
  getUser(id: string): Promise<{ user: User }> {
    return apiFetch<{ user: User }>('GET', '/users/' + id);
  },
  /** Admin edit of a staff account (user_management edit). Whitelisted server-side;
   *  used for the VCO can_deliver toggle. */
  adminUpdateUser(
    id: string,
    body: { can_deliver?: boolean } & Record<string, unknown>,
  ): Promise<{ message: string; user: User }> {
    return apiFetch('PATCH', '/users/' + id, body);
  },
  /** active | suspended | blocked. A block needs a reason (server enforces). */
  setUserStatus(
    id: string,
    status: AccountStatus,
    reason?: string,
    /** Go ahead although they still hold parcels, jobs or cash (ApiError 409 'holding'). */
    force = false,
  ): Promise<{ message: string; user: User }> {
    return apiFetch('PATCH', '/users/' + id + '/status', { status, reason: reason || null, force });
  },
  getUserStatusHistory(id: string): Promise<{ history: UserStatusHistoryEntry[] }> {
    return apiFetch<{ history: UserStatusHistoryEntry[] }>(
      'GET',
      '/users/' + id + '/status-history',
    );
  },
  /* Record-change trail from the DB audit trigger, and every login attempt.
   * Both are Head Office / State Head only — a scoped admin gets a 403, so
   * callers must gate the UI (canSeeAudit) rather than let the sheet fault. */
  getUserAuditLog(id: string): Promise<UserAuditResponse> {
    return apiFetch<UserAuditResponse>('GET', '/users/' + id + '/audit-log');
  },
  getUserLoginHistory(id: string): Promise<LoginHistoryResponse> {
    return apiFetch<LoginHistoryResponse>('GET', '/users/' + id + '/login-history');
  },

  // ── Admin: registrations (seller signups awaiting review) ──
  /** Role-scoped server-side. status: pending_review|payment_pending|active|rejected|all. */
  getRegistrations(status?: string): Promise<{ registrations: Registration[] }> {
    const qs = status ? '?status=' + encodeURIComponent(status) : '';
    return apiFetch<{ registrations: Registration[] }>('GET', '/registrations' + qs);
  },
  getRegistration(id: string): Promise<{ registration: Registration }> {
    return apiFetch<{ registration: Registration }>('GET', '/registrations/' + id);
  },
  /** Activates the seller's login → 'suspended' (payment screen only). No amount here. */
  approveRegistration(id: string): Promise<{ message: string; registration: Registration }> {
    return apiFetch('POST', '/registrations/' + id + '/approve', {});
  },
  rejectRegistration(id: string, reason: string): Promise<{ message: string }> {
    return apiFetch('POST', '/registrations/' + id + '/reject', { reason });
  },
  /** Manual (offline-paid) activation: only valid while approval_status = payment_pending. */
  confirmRegistrationPayment(id: string): Promise<{ message: string; registration: Registration }> {
    return apiFetch('POST', '/registrations/' + id + '/confirm-payment', {});
  },

  // ── Admin: profile change requests (Head Office only) ──
  /** status: pending|approved|rejected|payment_pending. Default pending. */
  getChangeRequests(status?: string): Promise<{ requests: ProfileChangeRequest[] }> {
    const qs = status ? '?status=' + encodeURIComponent(status) : '';
    return apiFetch<{ requests: ProfileChangeRequest[] }>('GET', '/users/change-requests' + qs);
  },
  /** A renewal needs renewal_amount (RUPEES) → sends the seller a payment request.
   *  A regular change applies the fields straight away. */
  approveChangeRequest(
    id: string,
    opts?: { notes?: string; renewal_amount?: number },
  ): Promise<{ message: string; payment_reference?: string }> {
    return apiFetch('POST', '/users/change-requests/' + id + '/approve', {
      notes: opts?.notes || null,
      ...(opts?.renewal_amount != null ? { renewal_amount: opts.renewal_amount } : {}),
    });
  },
  rejectChangeRequest(id: string, notes?: string): Promise<{ message: string }> {
    return apiFetch('POST', '/users/change-requests/' + id + '/reject', { notes: notes || null });
  },
  /** Renewal step 2: mark the payment received → extends the subscription. */
  confirmRenewalPayment(id: string): Promise<{ message: string }> {
    return apiFetch('POST', '/users/change-requests/' + id + '/confirm-renewal-payment', {});
  },

  // ── Admin: product catalog (writes are Head Office only, enforced server-side) ──
  /** Full catalogue detail: the product + every farmer listing for it. */
  getProduct(id: string): Promise<{ product: Product; listings: unknown[] }> {
    return apiFetch<{ product: Product; listings: unknown[] }>('GET', '/products/' + id);
  },
  createProduct(body: ProductPayload): Promise<{ message: string; product: Product }> {
    return apiFetch('POST', '/products', body);
  },
  updateProduct(id: string, body: ProductPayload): Promise<{ message: string; product: Product }> {
    return apiFetch('PATCH', '/products/' + id, body);
  },
  /** Upserts per-district govt/market prices. Amounts are RUPEES here. */
  saveProductPrices(id: string, prices: ProductPriceInput[]): Promise<{ message: string }> {
    return apiFetch('PUT', '/products/' + id + '/prices', { prices });
  },
  /** Removes one district's price — the only way to take a district off a product
   *  (saveProductPrices upserts and never deletes). */
  deleteProductPrice(id: string, district: string): Promise<{ message: string }> {
    return apiFetch('DELETE', '/products/' + id + '/prices/' + encodeURIComponent(district));
  },
  deleteProduct(id: string): Promise<{ message: string }> {
    return apiFetch('DELETE', '/products/' + id);
  },

  // ── Admin: returns queue (role-scoped server-side) ──
  getReturns(): Promise<AdminReturnsResponse> {
    return apiFetch<AdminReturnsResponse>('GET', '/returns');
  },
  /** Accept or reject a pending return. A rejected return is closed; an accepted
   *  one still needs collectReturn to trigger the refund. */
  decideReturn(
    id: string,
    decision: 'accepted' | 'rejected',
  ): Promise<{ message: string; return: AdminReturn }> {
    return apiFetch('PATCH', '/returns/' + id + '/decide', { decision });
  },
  /** Mark accepted goods collected → triggers the refund. */
  collectReturn(id: string): Promise<{
    message: string;
    return: AdminReturn;
    refund: { amount_paise: number; to: string };
  }> {
    return apiFetch('PATCH', '/returns/' + id + '/collect', {});
  },

  // ── Admin: payouts (role-scoped list; settlement is a global batch) ──
  /** Admin view: carries the farmer + bank join (unlike the farmer getPayouts). */
  getAdminPayouts(): Promise<AdminPayoutsResponse> {
    return apiFetch<AdminPayoutsResponse>('GET', '/payouts');
  },
  /** Creates pending payout records for every delivered, unsettled order. Global,
   *  not district-scoped — the UI restricts the trigger to Head Office. */
  runSettlement(): Promise<RunSettlementResponse> {
    return apiFetch<RunSettlementResponse>('POST', '/payouts/run', {});
  },

  // ── Employees ──
  getMyEmployeeRecord(): Promise<MyEmployeeResponse> {
    return apiFetch<MyEmployeeResponse>('GET', '/employees/me');
  },

  // ── Admin: employee tracker (Head Office / State Head / HR Admin / BoD) ──
  /** Optional filters: status, approval_status, q (search).
   *  Removed employees are excluded — use getRemovedEmployees() for those. */
  getEmployees(params?: Record<string, string>): Promise<EmployeesResponse> {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return apiFetch<EmployeesResponse>('GET', '/employees' + qs);
  },
  /** ONLY the removed employees. A separate call, not a filter on the list above,
   *  because the server treats them as a different set — they are absent from every
   *  ordinary employee query by design. */
  getRemovedEmployees(): Promise<EmployeesResponse> {
    return apiFetch<EmployeesResponse>('GET', '/employees?deleted=1');
  },
  getEmployee(id: string): Promise<{ employee: Employee }> {
    return apiFetch<{ employee: Employee }>('GET', '/employees/' + id);
  },
  /** Look an employee up by Employee ID. `existing_login_id` is the staff login bound
   *  to that ID, or null if they never got one — an Employee ID does NOT imply a login.
   *  404s for a removed employee. */
  lookupEmployee(empId: string): Promise<{ employee: Employee; existing_login_id: string | null }> {
    return apiFetch('GET', '/employees/lookup/' + encodeURIComponent(empId));
  },
  getEmployeeHistory(id: string): Promise<EmployeeAuditResponse> {
    return apiFetch<EmployeeAuditResponse>('GET', '/employees/' + id + '/history');
  },
  /** Approve a pending employee → issues the Employee ID and marks them active. */
  approveEmployee(id: string): Promise<{ message: string; employee: Employee }> {
    return apiFetch('PATCH', '/employees/' + id + '/approve', {});
  },
  rejectEmployee(id: string, reason?: string): Promise<{ message: string; employee: Employee }> {
    return apiFetch('PATCH', '/employees/' + id + '/reject', { reason: reason || null });
  },
  /** Managers for the reporting-manager picker — scoped to a Work District +
   *  Department (both required); pass the employee's own id to exclude self. */
  getManagers(params: {
    district: string;
    department: string;
    exclude?: string;
  }): Promise<{ managers: Employee[] }> {
    const qs = new URLSearchParams({
      district: params.district,
      department: params.department,
      ...(params.exclude ? { exclude: params.exclude } : {}),
    }).toString();
    return apiFetch<{ managers: Employee[] }>('GET', '/employees/managers?' + qs);
  },
  /** BoD/HR-flagged records auto-approve and get an Employee ID immediately;
   *  everyone else is created pending. */
  createEmployee(body: EmployeePayload): Promise<{ message: string; employee: Employee }> {
    return apiFetch('POST', '/employees', body);
  },
  /** emp_id is never editable; trust flags honoured only for minters. */
  updateEmployee(
    id: string,
    body: EmployeePayload,
  ): Promise<{ message: string; employee: Employee }> {
    return apiFetch('PATCH', '/employees/' + id, body);
  },
  /** Remove an employee — a SOFT delete. The record and its audit history survive
   *  (they are what the removal exists to preserve), and the login joined to their
   *  Employee ID is revoked: requireAuth re-reads the user row on every request, so
   *  they are signed out on their very next call rather than when their token expires.
   *  Reversible with restoreEmployee(). */
  removeEmployee(id: string, force = false): Promise<RemoveEmployeeResponse> {
    return apiFetch<RemoveEmployeeResponse>(
      'DELETE',
      '/employees/' + id + (force ? '?force=1' : ''),
    );
  },
  /** Undo a removal — for the re-hire, and for the misclick. Brings back the record
   *  and re-enables the login. */
  restoreEmployee(id: string): Promise<RestoreEmployeeResponse> {
    return apiFetch<RestoreEmployeeResponse>('POST', '/employees/' + id + '/restore', {});
  },

  /** Register the native app's push token (FCM/APNs) against the signed-in user, so
   *  the backend can target a notification at this device. Called after sign-in from
   *  the Capacitor shell; a no-op in the browser (see apps/web/src/native/push.ts). */
  registerPushToken(
    token: string,
    platform: 'android' | 'ios' | 'web',
  ): Promise<{ message: string }> {
    return apiFetch('POST', '/notifications/device', { token, platform });
  },

  /** Drop this device's push token on sign-out, so a signed-out phone stops receiving
   *  the previous user's notifications. */
  unregisterPushToken(token: string): Promise<{ message: string }> {
    return apiFetch('DELETE', '/notifications/device', { token });
  },

  // ── In-app notification bell (migration 053) ──
  /** The signed-in user's notification feed, newest first, with the unread count. */
  getNotifications(limit = 20, offset = 0): Promise<NotificationsResponse> {
    return apiFetch<NotificationsResponse>('GET', `/notifications?limit=${limit}&offset=${offset}`);
  },
  /** Cheap unread-count poll for the badge. */
  getUnreadCount(): Promise<{ unread: number }> {
    return apiFetch<{ unread: number }>('GET', '/notifications/unread-count');
  },
  /** Mark one notification (by id) or all of them read. */
  markNotificationsRead(target: { id?: string; all?: boolean }): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>('POST', '/notifications/read', target);
  },

  // ── Seller product requests (migration 054) ──
  /** A seller proposes a product that isn't in the catalogue yet. */
  createProductRequest(payload: {
    name: string;
    unit: string;
    regional_name?: string;
    category?: string;
    note?: string;
  }): Promise<{ message: string; request: ProductRequest }> {
    return apiFetch('POST', '/product-requests', payload);
  },
  /** A seller's own requests, or (for a reviewer) all — optionally by status. */
  getProductRequests(status?: ProductRequestStatus): Promise<ProductRequestsResponse> {
    const qs = status ? '?status=' + status : '';
    return apiFetch<ProductRequestsResponse>('GET', '/product-requests' + qs);
  },
  /** Reviewer: approve a request, creating the catalogue product under `code`. */
  approveProductRequest(
    id: string,
    body: {
      code: string;
      category?: string;
      product_group?: string;
      sub_type?: string;
      regional_name?: string;
      platform_fee_pct?: number;
    },
  ): Promise<{ message: string; product: Product }> {
    return apiFetch('POST', '/product-requests/' + id + '/approve', body);
  },
  /** Reviewer: reject a request with a reason. */
  rejectProductRequest(id: string, reason: string): Promise<{ message: string }> {
    return apiFetch('POST', '/product-requests/' + id + '/reject', { reason });
  },

  // ── Support tickets (migration 055) ──
  /** Any signed-in user raises a support ticket. */
  createSupportTicket(payload: {
    subject: string;
    message: string;
    category?: string;
    order_id?: string;
  }): Promise<{ message: string; ticket: SupportTicket }> {
    return apiFetch('POST', '/support', payload);
  },
  /** The user's own tickets, or (for staff) the whole queue — optionally by status. */
  getSupportTickets(status?: SupportStatus): Promise<SupportTicketsResponse> {
    const qs = status ? '?status=' + status : '';
    return apiFetch<SupportTicketsResponse>('GET', '/support' + qs);
  },
  /** Staff work a ticket: change status, leave a note, or claim it. */
  updateSupportTicket(
    id: string,
    body: { status?: SupportStatus; admin_note?: string; assign_me?: boolean },
  ): Promise<{ message: string; ticket: SupportTicket }> {
    return apiFetch('PATCH', '/support/' + id, body);
  },

  // ── Field-staff attendance (A5) ──
  /** Field staff go on duty for today (optional check-in location). */
  checkIn(coords?: { lat: number; lng: number }): Promise<MyAttendanceResponse> {
    return apiFetch<MyAttendanceResponse>('POST', '/attendance/check-in', coords || {});
  },
  /** Field staff go off duty for today. */
  checkOut(): Promise<MyAttendanceResponse> {
    return apiFetch<MyAttendanceResponse>('POST', '/attendance/check-out');
  },
  /** My duty status today. */
  getMyAttendance(): Promise<MyAttendanceResponse> {
    return apiFetch<MyAttendanceResponse>('GET', '/attendance/me');
  },
  /** Manager roster: who is on duty (attendance:view). */
  getAttendance(
    params: { date?: string; district?: string } = {},
  ): Promise<AttendanceListResponse> {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v) as [string, string][],
    ).toString();
    return apiFetch<AttendanceListResponse>('GET', '/attendance' + (qs ? '?' + qs : ''));
  },

  // ── Farmer field-visit log (migration 061) ──
  /** The farmers in the caller's area (farmer_management:view) — the visit picker. */
  getFarmers(): Promise<{ farmers: FarmerLite[] }> {
    return apiFetch<{ farmers: FarmerLite[] }>('GET', '/farmers');
  },
  /** Log a field visit to a farmer (farmer_management:create). */
  logFarmerVisit(body: {
    farmer_id: string;
    purpose: FarmerVisitPurpose;
    notes?: string;
  }): Promise<{ visit: FarmerVisit }> {
    return apiFetch<{ visit: FarmerVisit }>('POST', '/farmer-visits', body);
  },
  /** The area-scoped visit log (farmer_management:view). */
  getFarmerVisits(
    params: { farmer_id?: string; district?: string; limit?: number } = {},
  ): Promise<{ visits: FarmerVisit[] }> {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null) as [string, string][],
    ).toString();
    return apiFetch<{ visits: FarmerVisit[] }>('GET', '/farmer-visits' + (qs ? '?' + qs : ''));
  },

  // ── Admin: broadcast announcement (A2) ──
  /** Send one in-app notice to a segment (staff with the notifications module). */
  broadcastNotification(payload: {
    audience: 'consumers' | 'sellers' | 'all';
    district?: string;
    title: string;
    body: string;
  }): Promise<{ sent: number; message: string }> {
    return apiFetch('POST', '/notifications/broadcast', payload);
  },

  // ── Admin: CSV report export (A3) ──
  /** Download a CSV report (orders | payouts | users) as a Blob. */
  downloadReport(
    type: 'orders' | 'payouts' | 'users',
    params: { from?: string; to?: string; district?: string; role?: string } = {},
  ): Promise<Blob> {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v) as [string, string][],
    ).toString();
    return apiFetchBlob('/reports/' + type + '.csv' + (qs ? '?' + qs : ''));
  },

  // ── Wishlist (migration 056) ──
  /** The consumer's saved products (with catalogue detail). */
  getWishlist(): Promise<WishlistResponse> {
    return apiFetch<WishlistResponse>('GET', '/wishlist');
  },
  /** Save a product (idempotent). */
  addWishlist(productId: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>('POST', '/wishlist', { product_id: productId });
  },
  /** Remove a saved product. */
  removeWishlist(productId: string): Promise<{ ok: boolean }> {
    return apiFetch<{ ok: boolean }>('DELETE', '/wishlist/' + productId);
  },

  // ── Role & Permission Management ────────────────────────────────────────────
  /** The full RBAC matrix + vocabulary, for the management screen. */
  getRoles(): Promise<RolesResponse> {
    return apiFetch<RolesResponse>('GET', '/roles');
  },
  /** Replace the given modules' permissions + scope for one role. Modules omitted
   *  from `modules` are left unchanged. Busts the server permission cache. */
  updateRolePermissions(
    roleId: number,
    modules: Record<string, { actions: string[]; scope: string }>,
  ): Promise<{ message: string; role_id: number }> {
    return apiFetch('PATCH', '/roles/' + roleId, { modules });
  },
};

export type Api = typeof api;
