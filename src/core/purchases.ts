import { classifyStoreError } from './errors';
import { fallbackProduct, playOffer, subscriptionGroupOf, toProduct } from './products';
import type { PurchasesDeps, RawRow, StorePort } from './ports';
import { createQueue, type QueueEntry } from './queue';
import { createTransport, readEntitlements, readPurchase, readResults, type ServerAnswer } from './revenurat';
import { asAccountId, bool, isoOrNull, newestFirst, num, readTxn, str, type StoreTxn } from './rows';
import type {
  AnalyticsProps,
  Entitlement,
  KitError,
  OneTimePurchase,
  Product,
  ProductConfig,
  ProductsResult,
  ProductType,
  PurchaseEvent,
  PurchaseResult,
  Purchases,
  PurchasesConfig,
  RestoreItem,
  RestoreResult,
  State,
  StoreName,
} from './types';

/** Renewals land late and the phone may be offline. */
const GRACE_MS = 3 * 24 * 60 * 60 * 1000;
const STALE_MS = 5 * 60 * 1000;
/** Waits before attempts 2-4 of one flush. */
const RETRY_MS = [600, 2_400, 6_000];
/** expo-iap may hand a transaction only to the listener; Ask to Buy hands nothing. */
const SETTLE_MS = 30_000;
/** Play consumes of one purchase per session, one per flush; a buy tap of that product tries again. */
const CONSUME_TRIES = 5;
const REPORTED_CAP = 500;
const MAX_PROOFS = 100;
const KEYS = { cache: 'expo-iap-kit.v1.cache', queue: 'expo-iap-kit.v1.queue', reported: 'expo-iap-kit.v1.reported' };
/** Device-only mode keys its cache by the device: the store account owns its purchases, not the app account. */
const DEVICE = 'device';

type Offer = 'trial' | 'discount' | 'base' | 'none';
type Via = PurchaseEvent['via'];
type Answer = { entitlements: Record<string, Entitlement>; source: 'cache' | 'revenurat' | 'store'; checkedAt: number };
type Attempt = { kind: 'recorded'; body: Record<string, unknown> } | Exclude<ServerAnswer, { kind: 'ok' }> | { kind: 'waiting' };
type Waited = { txn: StoreTxn | null } | { error: unknown };
type Call<T> = { ok: true; value: T } | { ok: false; error: unknown };

export interface HeadlessPurchases extends Purchases {
  /** Resolves once no background work (flushes, listener deliveries, retries) is left. For tests. */
  idle(): Promise<void>;
}

export function createPurchases(config: PurchasesConfig, deps: PurchasesDeps): HeadlessPurchases {
  const device = config.verification === 'none';
  if (!device && (!config.apiKey?.startsWith('pk_') || !config.baseUrl)) {
    throw new Error('expo-iap-kit: RevenuRat mode needs `apiKey` (a pk_ key, never sk_) and `baseUrl`');
  }
  if (device && config.products.some((p) => p.type === 'consumable')) {
    throw new Error("expo-iap-kit: consumables need RevenuRat and a recoverable account; verification: 'none' can't sell them");
  }

  const { os, storage, logger } = deps;
  const store = config.enabled === false ? null : deps.store;
  const products = new Map<string, ProductConfig>(config.products.map((p) => [p.id, p]));
  const transport = device ? null : createTransport({ fetch: deps.fetch, apiKey: config.apiKey!, baseUrl: config.baseUrl! });
  const queue = createQueue((json) => persist(() => storage.setItem(KEYS.queue, json)));

  /** `undefined` until the first `setAccount`. */
  let account: string | null | undefined;
  /** Bumped on every account switch: an answer started under another epoch is dropped. */
  let epoch = 0;
  let answer: Answer | null = null;
  /** The cache slot read at configure, applied only if the first `setAccount` names its account. */
  let cachedSlot: (Answer & { accountId: string }) | null = null;
  let reachable = false;
  /** The store's own purchases, for the fallback while RevenuRat is away. */
  let storeRows: StoreTxn[] = [];
  let ownedElsewhere: string[] = [];
  /** The epoch a restore last answered for: until then `ownedElsewhere` is unknown, not empty. */
  let restoredEpoch = -1;
  let seq = 0;
  let appliedSeq = 0;
  let lastAnswerAt = 0;
  let manageOpened = false;
  let productsAnswered = false;
  let purchasing = false;
  let explicitRestoring = false;
  let restoring = 0;
  let reported: string[] = [];
  const storeProducts = new Map<string, { row: RawRow; product: Product }>();
  const inflight = new Map<string, { first: Promise<Attempt>; done: Promise<Attempt> }>();
  /** Recorded or refused and finished this session: a late duplicate delivery is ignored. */
  const settled = new Set<string>();
  /** Play consumes of a purchase that didn't take (rejected, or Play still lists it), this session. */
  const consumeTries = new Map<string, number>();
  /** Play purchases whose consume counted this session, by key: Play listing one again means it didn't take. */
  const consumed = new Map<string, QueueEntry>();
  let waiter: { productId: string; resolve(v: Waited): void } | null = null;
  const changeFns = new Set<(s: State) => void>();
  const purchaseFns = new Set<(e: PurchaseEvent) => void>();
  const tasks = new Set<Promise<unknown>>();
  let writes: Promise<void> = Promise.resolve();

  function track<T>(p: Promise<T>): Promise<T> {
    tasks.add(p);
    p.finally(() => tasks.delete(p)).catch(() => {});
    return p;
  }

  /** Storage writes in call order: a cache delete or queue removal can't be overtaken by an older write. */
  function persist(op: () => Promise<void>): Promise<void> {
    writes = writes.then(op).catch((error) => logger.warn('[iap] storage write failed', error));
    return writes;
  }

  async function read(key: string): Promise<unknown> {
    try {
      const raw = await storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      logger.warn('[iap] storage read failed', error);
      return null;
    }
  }

  /** Listeners are the app's: one that throws must not stop the others. */
  function notify<T>(fns: Set<(value: T) => void>, value: T): void {
    for (const fn of fns) {
      try {
        fn(value);
      } catch (error) {
        logger.warn('[iap] a listener threw', error);
      }
    }
  }

  /** Props never carry the account id, a token, a JWS or a transaction id. */
  function emit(name: string, props: AnalyticsProps): void {
    try {
      config.analytics?.(name, props);
    } catch {
      // The sink is the app's; its failure is not the purchase's.
    }
  }

  // ── store calls ──

  let connecting: Promise<boolean> | null = null;
  function connect(): Promise<boolean> {
    if (!store) return Promise.resolve(false);
    connecting ??= Promise.resolve()
      .then(() => store.initConnection())
      .then(
        () => true,
        (error) => {
          connecting = null;
          logger.warn('[iap] the store did not connect', error);
          return false;
        }
      );
    return connecting;
  }

  /** Never throws. A store-unavailable failure drops the connection: Play drops its BillingClient on its own. */
  async function call<T>(fn: (s: StorePort) => Promise<T>): Promise<Call<T>> {
    if (!store || !(await connect())) return { ok: false, error: { code: 'iap-not-available' } };
    try {
      return { ok: true, value: await fn(store) };
    } catch (error) {
      const c = classifyStoreError(error);
      if (c.kind === 'failed' && c.error === 'store_unavailable') connecting = null;
      return { ok: false, error };
    }
  }

  const ours = (rows: RawRow[]): StoreTxn[] =>
    rows.map((row) => readTxn(row, os)).filter((t): t is StoreTxn => t !== null && products.has(t.productId));

  /** The store's purchases of our products (iOS currentEntitlements, Play queryPurchases); null when it didn't answer. */
  async function storePurchases(): Promise<StoreTxn[] | null> {
    const r = await call((s) => s.getAvailablePurchases());
    return r.ok ? ours(r.value) : null;
  }

  const grantable = (t: StoreTxn) =>
    !t.pending && t.raw.isSuspendedAndroid !== true && (t.raw.purchaseState ?? 'purchased') === 'purchased';

  // ── state ──

  function namesOf(productId: string): string[] {
    const p = products.get(productId);
    return !p || p.type === 'consumable' ? [] : p.entitlements ?? ['default'];
  }

  const expired = (e: Entitlement, now: number) => e.expiresAt !== null && now >= Date.parse(e.expiresAt) + GRACE_MS;

  /** What a store row grants by itself: device-only mode, the store fallback, a queued purchase. */
  function localGrant(t: { productId: string; store: StoreName; raw: RawRow }): Entitlement {
    const renewal = (t.raw.renewalInfoIOS ?? null) as RawRow | null;
    const env = str(t.raw.environmentIOS);
    const graceUntil = num(renewal?.gracePeriodExpirationDate);
    return {
      active: true,
      expiresAt: isoOrNull(t.raw.expirationDateIOS),
      productId: t.productId,
      store: t.store,
      environment: env === null ? null : env === 'Production' ? 'Production' : 'Sandbox',
      // expo-iap 5 reports an iOS subscription's auto-renew only in `renewalInfoIOS` (handpiece).
      willRenew: os === 'ios' ? bool(renewal?.willAutoRenew) : bool(t.raw.autoRenewingAndroid) ?? bool(t.raw.isAutoRenewing),
      grace: graceUntil !== null && graceUntil > deps.now(),
    };
  }

  function grants(rows: StoreTxn[]): Record<string, Entitlement> {
    const out: Record<string, Entitlement> = {};
    for (const t of rows) {
      const grant = localGrant(t);
      for (const name of namesOf(t.productId)) {
        const prev = out[name];
        if (!prev || (prev.expiresAt !== null && (grant.expiresAt === null || grant.expiresAt > prev.expiresAt))) out[name] = grant;
      }
    }
    return out;
  }

  function computeState(): State {
    const now = deps.now();
    const empty = (status: State['status']): State => ({
      accountId: account ?? null,
      status,
      entitlements: {},
      source: 'none',
      checkedAt: null,
      ownedElsewhere: [],
      sandbox: false,
    });
    if (!device && account === undefined) return empty('unknown');
    if (!device && account === null) return empty('inactive');
    if (device && !store) return empty('inactive');

    const entitlements: Record<string, Entitlement> = {};
    // A live RevenuRat answer is the state as is: billing grace keeps `expiresAt` at the lapsed period end.
    const live = reachable && answer?.source === 'revenurat';
    for (const [name, e] of Object.entries(answer?.entitlements ?? {})) {
      entitlements[name] = !live && e.active && expired(e, now) ? { ...e, active: false } : e;
    }
    let source: State['source'] = answer?.source ?? 'none';
    const raise = (productId: string, grant: Entitlement, from?: 'store') => {
      if (expired(grant, now)) return;
      for (const name of namesOf(productId)) {
        if (entitlements[name]?.active) continue;
        entitlements[name] = grant;
        if (from) source = from;
      }
    };
    if (!device) {
      // The store fallback only adds, and only purchases stamped for this account (`owned_elsewhere` covers the rest).
      if (!reachable) for (const t of storeRows) if (t.stamp === account && grantable(t)) raise(t.productId, localGrant(t), 'store');
      // Charged, not yet recorded: grants until RevenuRat answers for good, and on Play only while Google
      // hasn't refunded it (unacknowledged for 3 days; Play rows carry no expiry).
      for (const e of queue.all()) {
        if (e.done || e.pending || e.account !== account) continue;
        if (e.store === 'play_store' && now >= (num(e.raw.transactionDate) ?? e.firstSeenAt) + GRACE_MS) continue;
        raise(e.productId, localGrant(e));
      }
    }
    const active = Object.values(entitlements).filter((e) => e.active);
    return {
      accountId: account ?? null,
      status: active.length > 0 ? 'active' : answer ? 'inactive' : 'unknown',
      entitlements,
      source,
      checkedAt: answer?.checkedAt ?? null,
      ownedElsewhere: [...ownedElsewhere],
      sandbox: active.length > 0 && active.every((e) => e.environment === 'Sandbox'),
    };
  }

  let state = computeState();
  let stateJson = JSON.stringify(state);
  const activeNames = (s: State) =>
    Object.keys(s.entitlements)
      .filter((n) => s.entitlements[n].active)
      .sort()
      .join(',');

  function recompute(): void {
    const next = computeState();
    const json = JSON.stringify(next);
    if (json === stateJson) return;
    const before = state;
    state = next;
    stateJson = json;
    if (before.status !== next.status || activeNames(before) !== activeNames(next)) {
      emit('iap_entitlement_changed', { status: next.status, entitlements: activeNames(next), source: next.source });
    }
    notify(changeFns, next);
  }

  function writeCache(): void {
    if (!answer) return;
    const slot = JSON.stringify({ accountId: device ? DEVICE : account, entitlements: answer.entitlements, savedAt: answer.checkedAt });
    void persist(() => storage.setItem(KEYS.cache, slot));
  }

  /** RevenuRat's answer is the state, applied in request-start order and only for the epoch it was asked in. */
  function applyServer(body: Record<string, unknown>, startedSeq: number, startedEpoch: number): void {
    reachable = true;
    if (startedEpoch === epoch && startedSeq > appliedSeq) {
      appliedSeq = startedSeq;
      answer = { entitlements: readEntitlements(body), source: 'revenurat', checkedAt: deps.now() };
      lastAnswerAt = answer.checkedAt;
      writeCache();
    }
    recompute();
  }

  function unreachable(): void {
    reachable = false;
    recompute();
  }

  // ── onPurchase ──

  /** `t.type` comes from the queue entry: a queued product may have left the config since. */
  function report(
    t: { key: string; productId: string; type: ProductType; store: StoreName; renewal: boolean | null },
    accountId: string | null,
    environment: string | null,
    purchase: OneTimePurchase | undefined,
    via: Via,
    offer: Offer
  ): void {
    // Renewals never; before iOS 17 a subscription transaction purchase() didn't start may be one.
    if (t.renewal === true || (t.renewal === null && via !== 'purchase')) return;
    if (reported.includes(t.key)) return;
    reported = [...reported, t.key].slice(-REPORTED_CAP);
    const snapshot = JSON.stringify(reported);
    void persist(() => storage.setItem(KEYS.reported, snapshot));
    notify(purchaseFns, { accountId, productId: t.productId, productType: t.type, store: t.store, environment, ...(purchase && { purchase }), via });
    const product = storeProducts.get(t.productId)?.product;
    emit('iap_purchase_completed', {
      product_id: t.productId,
      product_type: t.type,
      store: t.store,
      environment,
      price: product?.price ?? null,
      currency: product?.currency ?? null,
      offer,
      via,
    });
  }

  // ── queue ──

  async function enqueue(txn: StoreTxn): Promise<void> {
    queue.put({
      key: txn.key,
      store: txn.store,
      productId: txn.productId,
      type: products.get(txn.productId)!.type,
      proof: txn.proof,
      account: txn.stamp ?? account ?? null,
      firstSeenAt: deps.now(),
      attempts: 0,
      renewal: txn.renewal,
      raw: txn.raw,
    });
    await queue.save();
    recompute();
  }

  /** Whether Play still lists this purchase (a consumable: not consumed); null when it didn't answer. Any product, configured or not. */
  async function playHolds(key: string): Promise<boolean | null> {
    const r = await call((s) => s.getAvailablePurchases());
    return r.ok ? r.value.some((row) => readTxn(row, os)?.key === key) : null;
  }

  /** Finish only after RevenuRat recorded or definitively refused it; delete the entry once that succeeded. */
  async function finishEntry(entry: QueueEntry): Promise<void> {
    // Play: RevenuRat acknowledges server-side; a refused purchase is left for Play to refund.
    const finish = entry.store === 'app_store' || (entry.done === 'recorded' && entry.type === 'consumable');
    // RevenuRat never consumes, and a pack Play still holds can't be bought again. expo-iap 4.x resolves a
    // consume that failed (openiap-google 2.2.1 drops consumeAsync's result): it counts once Play stops listing it.
    const consume = finish && entry.store === 'play_store';
    const tries = consumeTries.get(entry.key) ?? 0;
    if (consume && tries >= CONSUME_TRIES) return;
    const r = finish ? await call((s) => s.finishTransaction(entry.raw, entry.type === 'consumable')) : null;
    if (r && !r.ok) {
      logger.warn('[iap] finishing a recorded purchase failed; retried on the next flush', r.error);
      if (consume) consumeTries.set(entry.key, tries + 1);
    } else if (consume && (await playHolds(entry.key)) !== false) {
      logger.warn('[iap] Play still holds a consumed purchase; consumed again on the next flush');
      consumeTries.set(entry.key, tries + 1);
    } else {
      queue.delete(entry.key);
      settled.add(entry.key);
      // openiap-google 2.2.1 answers an empty list when Play didn't answer: kept so a later listing consumes it again.
      if (consume) consumed.set(entry.key, entry);
    }
    await queue.save();
    recompute();
  }

  /**
   * Play lists a purchase whose consume counted this session (its check read an empty list that was a failure):
   * back in the queue as recorded, so the next flush consumes it again and never sends it again.
   */
  async function requeueConsumed(t: StoreTxn): Promise<boolean> {
    const entry = consumed.get(t.key);
    if (!entry) return false;
    consumed.delete(t.key);
    settled.delete(t.key);
    consumeTries.set(t.key, (consumeTries.get(t.key) ?? 0) + 1);
    queue.put({ ...entry, raw: t.raw, proof: t.proof, done: 'recorded' });
    await queue.save();
    return true;
  }

  async function settle(entry: QueueEntry, acct: string, ans: ServerAnswer, s: number, e: number, via: Via, offer: Offer): Promise<Attempt> {
    if (ans.kind === 'none') {
      unreachable();
      return ans;
    }
    reachable = true;
    if (ans.kind === 'pending') {
      entry.pending = true;
      await queue.save();
      recompute();
      return ans;
    }
    if (ans.kind === 'refused') {
      entry.done = 'refused';
      // Another account holds it and no restore said so: offer "Use it here", and keep a second plan from
      // being charged and refused the same way. A consumable can't move.
      if (ans.status === 409 && e === epoch && entry.type !== 'consumable' && !ownedElsewhere.includes(entry.productId)) {
        ownedElsewhere = [...ownedElsewhere, entry.productId];
      }
      emit('iap_purchase_refused', { product_id: entry.productId, code: ans.code });
      await finishEntry(entry);
      return ans;
    }
    applyServer(ans.body, s, e);
    entry.done = 'recorded';
    report(entry, acct, str(ans.body.environment), readPurchase(ans.body), via, offer);
    await finishEntry(entry);
    return { kind: 'recorded', body: ans.body };
  }

  /**
   * One submission per key: a second delivery joins it. `first` settles after the
   * first attempt (what `purchase()` reports); the rest retry in the background.
   */
  function submit(key: string, via: Via, offer: Offer = 'none'): { first: Promise<Attempt>; done: Promise<Attempt> } {
    const running = inflight.get(key);
    if (running) return running;
    let resolveFirst!: (a: Attempt) => void;
    const first = new Promise<Attempt>((resolve) => (resolveFirst = resolve));
    const done = (async (): Promise<Attempt> => {
      let last: Attempt = { kind: 'waiting' };
      try {
        for (let i = 0; i <= RETRY_MS.length; i++) {
          if (i > 0) await deps.sleep(RETRY_MS[i - 1]);
          const entry = queue.get(key);
          if (!entry) break;
          if (entry.done) {
            await finishEntry(entry);
            last = entry.done === 'recorded' ? { kind: 'recorded', body: {} } : { kind: 'refused', status: 0, code: 'refused' };
            break;
          }
          // The purchase belongs to its stamp (D2), else the account it was delivered under, else the current one.
          const acct = entry.account ?? account ?? null;
          if (!acct) break;
          entry.attempts += 1;
          const s = ++seq;
          const e = acct === account ? epoch : -1;
          last = await settle(entry, acct, await transport!.receipt(acct, entry), s, e, via, offer);
          resolveFirst(last);
          if (last.kind !== 'none') break;
          if (!entry.queuedReported) {
            entry.queuedReported = true;
            emit('iap_purchase_queued', { product_id: entry.productId, reason: last.reason });
          }
          await queue.save();
        }
      } catch (error) {
        // A bug here must not strand purchase() or the flush: the entry stays queued.
        logger.warn('[iap] submitting a purchase failed', error);
      }
      resolveFirst(last);
      return last;
    })().finally(() => inflight.delete(key));
    const submission = { first, done };
    inflight.set(key, submission);
    track(done);
    return submission;
  }

  let flushing: Promise<void> | null = null;
  let flushAgain = false;

  /** Entries are sent one at a time; nothing is sent before the first `setAccount`. */
  function flush(): Promise<void> {
    if (device || !store || account === undefined) return Promise.resolve();
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    const run = (async () => {
      do {
        flushAgain = false;
        for (const entry of queue.all()) await submit(entry.key, 'queue').done;
      } while (flushAgain);
    })();
    flushing = run.finally(() => {
      flushing = null;
    });
    return track(flushing);
  }

  function resultOf(productId: string, a: Attempt): PurchaseResult {
    switch (a.kind) {
      case 'recorded': {
        const purchase = readPurchase(a.body);
        return {
          status: 'purchased',
          productId,
          entitlements: a.body.entitlements ? readEntitlements(a.body) : state.entitlements,
          ...(purchase && { purchase }),
          environment: str(a.body.environment),
        };
      }
      case 'pending':
        return { status: 'pending', productId };
      case 'refused':
        return a.status === 409
          ? { status: 'owned_elsewhere', productId }
          : { status: 'failed', productId, error: 'server_refused', code: a.code };
      default:
        // The store charged: "purchase received, confirming".
        return { status: 'queued', productId };
    }
  }

  // ── device-only ──

  async function deviceSettle(txn: StoreTxn, via: Via, offer: Offer = 'none'): Promise<PurchaseResult> {
    if (txn.pending) return { status: 'pending', productId: txn.productId };
    const finished = await call((s) => s.finishTransaction(txn.raw, false));
    if (finished.ok) settled.add(txn.key);
    else logger.warn('[iap] finishing a purchase failed; the store delivers it again', finished.error);
    if (grantable(txn)) {
      answer = { entitlements: { ...(answer?.entitlements ?? {}), ...grants([txn]) }, source: 'store', checkedAt: deps.now() };
      writeCache();
      recompute();
    }
    if (finished.ok) report({ ...txn, type: products.get(txn.productId)!.type }, account ?? null, txn.environment, undefined, via, offer);
    return { status: 'purchased', productId: txn.productId, entitlements: state.entitlements, environment: txn.environment };
  }

  /**
   * The store's answer replaces the state, except that a negative lowers a cached
   * grant only once the store answered a product fetch this foreground: offline,
   * StoreKit and Play answer from a stale copy where a renewed subscription reads lapsed.
   */
  async function deviceRefresh(given?: StoreTxn[]): Promise<void> {
    const rows = given ?? (await storePurchases());
    if (!rows) return;
    const fresh = grants(rows.filter(grantable));
    const cached = answer?.entitlements ?? {};
    const lowers = Object.entries(cached).some(([name, e]) => e.active && !fresh[name]?.active);
    if (lowers && !productsAnswered) await getProducts();
    const entitlements = lowers && !productsAnswered ? { ...cached, ...fresh } : fresh;
    answer = { entitlements, source: 'store', checkedAt: deps.now() };
    writeCache();
    recompute();
  }

  // ── RevenuRat refresh and restore ──

  async function refresh(): Promise<boolean> {
    if (device || !account) return false;
    const e = epoch;
    const s = ++seq;
    const ans = await transport!.subscriber(account);
    if (ans.kind === 'ok') {
      applyServer(ans.body, s, e);
      return true;
    }
    storeRows = (await storePurchases()) ?? storeRows;
    unreachable();
    return false;
  }

  async function ownedRows(mode: 'auto' | 'explicit'): Promise<StoreTxn[] | null> {
    const rows = await storePurchases();
    // AppStore.sync() may ask for the Apple ID password: only on a tap, and only when the device shows nothing.
    if (rows && rows.length === 0 && mode === 'explicit' && os === 'ios' && store?.syncIOS) {
      await call((s) => s.syncIOS!());
      return storePurchases();
    }
    return rows;
  }

  async function runRestore(mode: 'auto' | 'explicit'): Promise<RestoreResult> {
    const failed = (error: KitError): RestoreResult => {
      emit('iap_restore', { mode, status: 'failed', items: 0, error });
      return { status: 'failed', error };
    };
    const ok = (items: RestoreItem[], entitlements: Record<string, Entitlement>): RestoreResult => {
      const counts: AnalyticsProps = {};
      for (const item of items) counts[item.outcome] = ((counts[item.outcome] as number) ?? 0) + 1;
      emit('iap_restore', { mode, status: 'ok', items: items.length, ...counts });
      return { status: 'ok', items, entitlements };
    };
    // Taken together: an answer for `acct` must never apply under the epoch of an account set during the store query.
    const acct = account;
    const e = epoch;
    if (!device && !acct) return failed('no_account');
    const explicit = mode === 'explicit';
    if (explicit && (purchasing || explicitRestoring)) return failed('busy');
    if (explicit) explicitRestoring = true;
    restoring += 1;
    try {
      const rows = await ownedRows(mode);
      if (device) {
        if (!rows) return failed('store_unavailable');
        await deviceRefresh(rows);
        const owned = [...new Set(rows.filter(grantable).map((t) => t.productId))];
        return ok(owned.map((productId) => ({ productId, outcome: 'refreshed' })), state.entitlements);
      }
      if (!rows) {
        // The stub or an offline store still reads RevenuRat, so subscribers keep access.
        await refresh();
        return failed('store_unavailable');
      }
      storeRows = rows;
      // Unfinished transactions go through the queue, never through restore.
      const proofs = newestFirst(rows.filter((t) => grantable(t) && !queue.get(t.key))).slice(0, MAX_PROOFS);
      if (proofs.length === 0) {
        if (!(await refresh())) return failed('server_unavailable');
        if (e === epoch) {
          ownedElsewhere = [];
          restoredEpoch = e;
          recompute();
        }
        return ok([], state.entitlements);
      }
      const s = ++seq;
      const ans = await transport!.restore(acct!, mode, proofs);
      if (ans.kind !== 'ok') {
        unreachable();
        return failed('server_unavailable');
      }
      applyServer(ans.body, s, e);
      const items = readResults(ans.body);
      if (e === epoch) {
        ownedElsewhere = [...new Set(items.filter((i) => i.outcome === 'owned_elsewhere').map((i) => i.productId))];
        restoredEpoch = e;
        recompute();
        if (mode === 'auto' && ownedElsewhere.length > 0) emit('iap_owned_elsewhere', { product_ids: ownedElsewhere.join(',') });
      }
      return ok(items, readEntitlements(ans.body));
    } finally {
      restoring -= 1;
      if (explicit) explicitRestoring = false;
    }
  }

  // ── products ──

  async function groupEligibility(rows: RawRow[]): Promise<Map<string, boolean | null>> {
    const out = new Map<string, boolean | null>();
    if (os !== 'ios' || !store?.isEligibleForIntroOfferIOS) return out;
    const groups = [...new Set(rows.map(subscriptionGroupOf).filter((g): g is string => g !== null))];
    await Promise.all(
      groups.map(async (group) => {
        const r = await call((s) => s.isEligibleForIntroOfferIOS!(group));
        out.set(group, r.ok && typeof r.value === 'boolean' ? r.value : null);
      })
    );
    return out;
  }

  async function getProducts(): Promise<ProductsResult> {
    await ready;
    let error: string | undefined;
    const answered = new Map<string, RawRow | null>();
    // One fetch per type, every time: offers change and are used up elsewhere.
    for (const type of ['subs', 'in-app'] as const) {
      const list = config.products.filter((p) => (p.type === 'auto_renewable') === (type === 'subs'));
      if (list.length === 0) continue;
      const r = await call((s) => s.fetchProducts(list.map((p) => p.id), type));
      if (!r.ok) {
        const c = classifyStoreError(r.error);
        error = c.kind === 'failed' ? c.error : 'unknown';
        continue;
      }
      const byId = new Map(r.value.map((row) => [str(row.id) ?? str(row.productId), row]));
      for (const p of list) answered.set(p.id, byId.get(p.id) ?? null);
    }
    const eligible = await groupEligibility([...answered.values()].filter((row): row is RawRow => row !== null));
    const list: Product[] = [];
    for (const cfg of config.products) {
      const row = answered.get(cfg.id);
      const product = row ? toProduct(cfg, row, os, (group) => (group ? eligible.get(group) ?? null : null)) : null;
      if (row && product) storeProducts.set(cfg.id, { row, product });
      else if (row !== undefined) storeProducts.delete(cfg.id);
      const shown = product ?? fallbackProduct(cfg);
      if (shown) list.push(shown);
    }
    if (list.some((p) => p.fromStore)) productsAnswered = true;
    const source = list.length === 0 ? 'none' : list.every((p) => p.fromStore) ? 'store' : 'fallback';
    emit('iap_products_loaded', { source, count: list.length, ...(error && { error }) });
    return { products: list, source, ...(error && { error }) };
  }

  // ── purchase ──

  async function requestFor(cfg: ProductConfig, known: { row: RawRow; product: Product }, offerId?: string): Promise<{ request: unknown; offer: Offer } | KitError> {
    const sub = cfg.type === 'auto_renewable';
    const type = sub ? 'subs' : 'in-app';
    if (os === 'ios') {
      // StoreKit applies intro offers and same-group plan changes itself.
      const { introOffer, introEligible } = known.product;
      const offer: Offer = !sub ? 'none' : introOffer && introEligible !== false ? introOffer.kind : 'base';
      // Never finished automatically: the kit finishes once RevenuRat recorded it.
      const apple = { sku: cfg.id, andDangerouslyFinishTransactionAutomatically: false, ...(account && { appAccountToken: account }) };
      return { request: { type, request: { apple } }, offer };
    }
    // Never obfuscatedProfileId.
    const google: Record<string, unknown> = { skus: [cfg.id], ...(account && { obfuscatedAccountId: account }) };
    if (!sub) return { request: { type, request: { google } }, offer: 'none' };
    const chosen = playOffer(known.row, offerId);
    if (!chosen) return 'product_unavailable';
    google.subscriptionOffers = [{ sku: cfg.id, offerToken: chosen.token }];
    // Another of this app's subscriptions active on this Play account: replace it, or Play bills both.
    const owned = await storePurchases();
    if (!owned) return 'store_unavailable';
    const current = newestFirst(
      owned.filter((t) => grantable(t) && t.productId !== cfg.id && products.get(t.productId)?.type === 'auto_renewable')
    )[0];
    if (current) {
      google.purchaseToken = current.proof;
      google.subscriptionProductReplacementParams = { oldProductId: current.productId, replacementMode: 'with-time-proration' };
    }
    return { request: { type, request: { google } }, offer: chosen.kind };
  }

  /** The promise's transaction, else the listener's first delivery or error for the product, else none after 30 s. */
  async function requestAndWait(productId: string, request: unknown): Promise<Waited> {
    let captured: Waited | null = null;
    let resolveWaiter!: (v: Waited) => void;
    const delivered = new Promise<Waited>((resolve) => (resolveWaiter = resolve));
    waiter = {
      productId,
      resolve: (v) => {
        waiter = null;
        captured = v;
        resolveWaiter(v);
      },
    };
    try {
      const r = await call((s) => s.requestPurchase(request));
      const got = captured as Waited | null;
      if (!r.ok) return got && 'txn' in got ? got : { error: r.error };
      const txn = ours(r.value).find((t) => t.productId === productId);
      if (txn) {
        // The waiter caught another transaction of this product (a renewal, an approval, a replay): it goes the listener's way.
        if (got && 'txn' in got && got.txn && got.txn.key !== txn.key) void track(fromListener(got.txn));
        return { txn };
      }
      return await Promise.race([delivered, deps.sleep(SETTLE_MS).then((): Waited => ({ txn: null }))]);
    } finally {
      waiter = null;
    }
  }

  async function alreadyOwned(productId: string): Promise<PurchaseResult> {
    if (device) await deviceRefresh();
    else await runRestore('auto');
    // Two products may share an entitlement, and RevenuRat names one product per entitlement.
    const owned = ownedElsewhere.includes(productId)
      ? undefined
      : Object.values(state.entitlements).find((e) => e.active && e.productId === productId) ??
        namesOf(productId).map((name) => state.entitlements[name]).find((e) => e?.active);
    return owned
      ? { status: 'purchased', productId, entitlements: state.entitlements, environment: owned.environment }
      : { status: 'owned_elsewhere', productId };
  }

  /**
   * Play refuses a consumable (ITEM_ALREADY_OWNED) while it holds an earlier pack of it: one this session never
   * saw (bought on another phone, delivered while the app was away) or one whose consume didn't take. That pack
   * goes through the queue like any purchase (recorded, then consumed; one this session recorded is only consumed);
   * `cleared` once Play no longer holds it. Android only.
   */
  async function deliverHeld(productId: string): Promise<'cleared' | 'held' | Exclude<Attempt, { kind: 'recorded' }>> {
    const rows = await storePurchases();
    if (!rows) return 'held';
    for (const t of rows) {
      if (t.productId !== productId) continue;
      if (t.pending) return { kind: 'pending' };
      if (!(await requeueConsumed(t))) await enqueue(t);
      // The player asked: consume again even if this session gave up on it.
      consumeTries.delete(t.key);
      const a = await submit(t.key, 'queue').first;
      if (a.kind !== 'recorded' && a.kind !== 'waiting') return a;
      if (queue.get(t.key)) return 'held';
    }
    return 'cleared';
  }

  async function fromPurchase(txn: StoreTxn, offer: Offer): Promise<PurchaseResult> {
    if (device) return deviceSettle(txn, 'purchase', offer);
    if (settled.has(txn.key)) {
      return { status: 'purchased', productId: txn.productId, entitlements: state.entitlements, environment: txn.environment };
    }
    // Written before the first submit.
    await enqueue(txn);
    return resultOf(txn.productId, await submit(txn.key, 'purchase', offer).first);
  }

  async function purchase(productId: string, opts: { offerId?: string } = {}): Promise<PurchaseResult> {
    await ready;
    const fail = (error: KitError, extra: { code?: string; storeCode?: string } = {}): PurchaseResult => {
      emit('iap_purchase_failed', { product_id: productId, error, ...(extra.storeCode && { store_code: extra.storeCode }) });
      return { status: 'failed', productId, error, ...extra };
    };
    const pending = (): PurchaseResult => {
      emit('iap_purchase_pending', { product_id: productId });
      return { status: 'pending', productId };
    };
    if (!store) return fail('store_unavailable');
    if (!device && !account) return fail('no_account');
    if (purchasing || explicitRestoring) return fail('busy');
    const cfg = products.get(productId);
    if (!cfg) return fail('product_unavailable');
    purchasing = true;
    try {
      if (!storeProducts.has(productId)) await getProducts();
      const known = storeProducts.get(productId);
      if (!known) return fail('product_unavailable');
      // The guard below needs this account's restore answer, which may still be in flight or have failed (offline
      // launch): ask now, before the store can charge. If RevenuRat doesn't answer, the purchase goes ahead.
      if (!device && cfg.type === 'auto_renewable' && restoredEpoch !== epoch) await runRestore('auto');
      // The store would change that plan and RevenuRat answer 409 after charging: offer "Use it here" instead.
      if (cfg.type === 'auto_renewable' && ownedElsewhere.some((id) => products.get(id)?.type === 'auto_renewable')) {
        return { status: 'owned_elsewhere', productId };
      }
      const built = await requestFor(cfg, known, opts.offerId);
      if (typeof built === 'string') return fail(built);
      emit('iap_purchase_started', {
        product_id: productId,
        product_type: cfg.type,
        offer: built.offer,
        price: known.product.price,
        currency: known.product.currency,
      });
      let outcome = await requestAndWait(productId, built.request);
      // Play only: on iOS already-owned goes to the auto restore below, as for any product.
      const heldPack = (o: Waited) =>
        os === 'android' && cfg.type === 'consumable' && 'error' in o && classifyStoreError(o.error).kind === 'already_owned';
      if (heldPack(outcome)) {
        // Never owned_elsewhere for a consumable: deliver the pack Play holds, then ask once more.
        const held = await deliverHeld(productId);
        if (held === 'held') return fail('store_unavailable', { storeCode: 'already-owned' });
        if (held !== 'cleared') {
          if (held.kind === 'pending') return pending();
          if (held.kind === 'refused') return fail('server_refused', { code: held.code });
          // The earlier pack was charged; RevenuRat hasn't answered yet and the queue keeps sending it.
          return { status: 'queued', productId };
        }
        outcome = await requestAndWait(productId, built.request);
        if (heldPack(outcome)) return fail('store_unavailable', { storeCode: 'already-owned' });
      }
      if ('error' in outcome) {
        const c = classifyStoreError(outcome.error);
        if (c.kind === 'cancelled') {
          emit('iap_purchase_cancelled', { product_id: productId });
          return { status: 'cancelled', productId };
        }
        if (c.kind === 'pending') return pending();
        if (c.kind === 'already_owned') return await alreadyOwned(productId);
        return fail(c.error, c.storeCode ? { storeCode: c.storeCode } : {});
      }
      // Ask to Buy, deferred, Play PENDING: no grant, nothing sent, nothing finished.
      if (!outcome.txn || outcome.txn.pending) return pending();
      const result = await fromPurchase(outcome.txn, built.offer);
      if (result.status === 'pending') return pending();
      if (result.status === 'failed') return fail(result.error, { ...(result.code && { code: result.code }) });
      return result;
    } finally {
      purchasing = false;
    }
  }

  // ── listener, launch, foreground ──

  async function fromListener(txn: StoreTxn): Promise<void> {
    if (txn.pending || settled.has(txn.key)) return;
    if (device) {
      await deviceSettle(txn, 'listener');
      return;
    }
    // Queued unfinished, even with no account yet: hxh finished those unsent (paid, never recorded).
    await enqueue(txn);
    if (account === undefined) return;
    submit(txn.key, 'listener');
    await flush();
  }

  // Bound before connecting: launch replays arrive during init.
  store?.onPurchaseUpdated((row) => {
    const txn = readTxn(row, os);
    if (!txn || !products.has(txn.productId)) return;
    if (waiter?.productId === txn.productId) return waiter.resolve({ txn });
    void track(fromListener(txn));
  });
  store?.onPurchaseError((error) => {
    const productId = str((error as RawRow | null)?.productId);
    if (waiter && (!productId || productId === waiter.productId)) waiter.resolve({ error });
  });

  const ready = (async () => {
    const [slot, keys, saved] = await Promise.all([read(KEYS.cache), read(KEYS.reported), read(KEYS.queue)]);
    queue.load(saved);
    if (Array.isArray(keys)) reported = keys.filter((k): k is string => typeof k === 'string');
    const s = slot as { accountId?: unknown; entitlements?: unknown; savedAt?: unknown } | null;
    if (s && typeof s.accountId === 'string' && s.entitlements && typeof s.entitlements === 'object') {
      cachedSlot = {
        accountId: s.accountId,
        entitlements: s.entitlements as Record<string, Entitlement>,
        source: 'cache',
        checkedAt: num(s.savedAt) ?? 0,
      };
    }
    if (device && cachedSlot?.accountId === DEVICE) answer = cachedSlot;
    recompute();
  })();

  /** The store is the queue's backup: wiped storage loses nothing. */
  async function feedBackup(): Promise<void> {
    const r = await call((s) => (os === 'ios' ? s.getUnfinishedIOS?.() ?? Promise.resolve([]) : s.getAvailablePurchases()));
    // The queue still goes out (a foreground relies on this flush).
    if (!r.ok) return flush();
    const txns = ours(r.value);
    if (os === 'android') storeRows = txns;
    for (const t of txns) {
      if (t.pending) continue;
      if (await requeueConsumed(t)) continue;
      if (settled.has(t.key)) continue;
      // Play: still unacknowledged (subscriptions, non-consumables) or unconsumed (consumables).
      if (os === 'android' && products.get(t.productId)!.type !== 'consumable' && t.raw.isAcknowledgedAndroid !== false) continue;
      if (device) await deviceSettle(t, 'listener');
      else await enqueue(t);
    }
    await flush();
  }

  void track(
    (async () => {
      await ready;
      if (!(await connect())) return;
      await feedBackup();
      if (device) await deviceRefresh();
    })()
  );

  deps.onForeground(() => {
    void track(
      (async () => {
        await ready;
        productsAnswered = false;
        if (device) {
          if (!purchasing && restoring === 0) await deviceRefresh();
          return;
        }
        // Play's own list too, as at launch: a pack bought on another phone or delivered while the app was away is
        // recorded and consumed now, not after a cold launch. Not during a purchase: its sheet backgrounds the app.
        if (os === 'android' && !purchasing) await feedBackup();
        else await flush();
        const stale = deps.now() - lastAnswerAt > STALE_MS;
        if (account && !purchasing && restoring === 0 && (manageOpened || stale)) {
          manageOpened = false;
          await refresh();
        }
      })()
    );
  });

  // ── public API ──

  return {
    setAccount(accountId) {
      const next = accountId === null ? null : asAccountId(accountId);
      if (accountId !== null && next === null) {
        // StoreKit silently drops a token that isn't a UUID: the purchase would belong to no one.
        throw Object.assign(new Error('invalid_account: the account id must be a UUID'), { code: 'invalid_account' });
      }
      if (next === account) return Promise.resolve();
      const first = account === undefined;
      account = next;
      const e = ++epoch;
      ownedElsewhere = [];
      if (!device) {
        answer = null;
        reachable = false;
      }
      recompute();
      return track(
        (async () => {
          await ready;
          if (device || e !== epoch) return;
          if (first && next && cachedSlot?.accountId === next) answer = cachedSlot;
          else await persist(() => storage.removeItem(KEYS.cache));
          cachedSlot = null;
          recompute();
          await flush();
          if (next && e === epoch) await runRestore('auto');
        })()
      );
    },

    getProducts,
    purchase,

    async restore({ mode }) {
      await ready;
      return runRestore(mode);
    },

    getState: () => state,

    onChange(fn) {
      changeFns.add(fn);
      return () => void changeFns.delete(fn);
    },

    onPurchase(fn) {
      purchaseFns.add(fn);
      return () => void purchaseFns.delete(fn);
    },

    async manageSubscriptions() {
      await ready;
      if (!store) return false;
      let opened: boolean;
      if (os === 'ios') {
        const shown = store.showManageSubscriptionsIOS ? (await call((s) => s.showManageSubscriptionsIOS!())).ok : false;
        opened = shown || (await deps.openUrl('https://apps.apple.com/account/subscriptions'));
      } else {
        const active = Object.values(state.entitlements).find(
          (e) => e.active && e.store === 'play_store' && products.get(e.productId)?.type === 'auto_renewable'
        );
        const query = active && deps.packageName ? `?sku=${encodeURIComponent(active.productId)}&package=${encodeURIComponent(deps.packageName)}` : '';
        opened = await deps.openUrl(`https://play.google.com/store/account/subscriptions${query}`);
      }
      // The next foreground refreshes regardless of the 5-minute throttle.
      manageOpened = true;
      return opened;
    },

    async idle() {
      while (tasks.size > 0) await Promise.allSettled([...tasks]);
    },
  };
}
