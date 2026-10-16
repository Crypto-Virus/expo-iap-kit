import {
  applyLocalExpiry,
  applyPurchase,
  applyStoreAnswer,
  decodeRecord,
  DEFAULT_GRACE_MS,
  encodeRecord,
  EMPTY_ENTITLEMENT,
  isEntitledRow,
} from './entitlement';
import { attempt, classifyStoreError, isUnavailableCode } from './errors';
import { createFinisher, type Finisher } from './finish';
import { fallbackResult, runFetchProducts } from './products';
import { purchaseProof } from './proof';
import { runPurchase } from './purchase';
import { runRestore } from './restore';
import {
  silentLogger,
  systemClock,
  type ClockPort,
  type IapPort,
  type LoggerPort,
  type PlatformPort,
  type StoragePort,
  type Unsubscribe,
} from './ports';
import type {
  Entitlement,
  EntitlementRow,
  ProductsResult,
  PurchaseOutcome,
  RawProduct,
  RawPurchase,
  RestoreOutcome,
  StoreAnswer,
} from './types';
import { getSubscriptionGroupId } from '../utils/introOffer';

export interface IapCoreConfig {
  /** The store. `createExpoIapPort(mod)` in production, a fake in tests. */
  iap: IapPort;
  platform: PlatformPort;
  productIds: string[];
  /** Omit to keep the core in memory and let the host own persistence. */
  storage?: StoragePort;
  clock?: ClockPort;
  logger?: LoggerPort;
  productType?: 'subs' | 'in-app';
  /** One-time purchases (a lifetime unlock) sold beside `productIds`. They are
   *  fetched as `in-app` and count toward the entitlement while owned. */
  nonConsumableIds?: string[];
  isConsumable?: boolean;
  /** Hand acknowledgement to the caller. Play refunds an unacknowledged purchase
   *  after three days, so a deferring caller MUST call `finish` itself. */
  deferFinish?: boolean;
  storageKey?: string;
  gracePeriodMs?: number;
  fallbackProducts?: RawProduct[];
  mergeFallbacks?: boolean;
  /** Skip the product scan when the group id is already known (iOS intro offers). */
  subscriptionGroupId?: string | null;
}

export interface IapCore {
  connect(): Promise<StoreAnswer<true>>;
  dispose(): Promise<void>;
  /** Read the persisted entitlement. Never downgrades a live store answer. */
  hydrate(): Promise<Entitlement>;
  refreshEntitlement(): Promise<Entitlement>;
  getEntitlement(): Entitlement;
  /** Why the last store call could not be answered, or null if it was. Lets a
   *  host report the store's own message instead of inventing one. */
  lastStoreError(): { code?: string; message?: string } | null;
  subscribe(listener: (entitlement: Entitlement) => void): Unsubscribe;
  getProducts(): Promise<ProductsResult>;
  purchase(productId: string): Promise<PurchaseOutcome>;
  restore(): Promise<RestoreOutcome>;
  finish(purchase: RawPurchase): Promise<void>;
  /** `null` means "could not determine" — never conflate it with "not eligible". */
  checkIntroEligibility(): Promise<boolean | null>;
  onPurchaseEvent(listener: (outcome: PurchaseOutcome) => void): Unsubscribe;
}

const DEFAULT_STORAGE_KEY = 'expo-iap-kit-entitlement';

export function createIapCore(config: IapCoreConfig): IapCore {
  const clock = config.clock ?? systemClock;
  const logger = config.logger ?? silentLogger;
  const storageKey = config.storageKey ?? DEFAULT_STORAGE_KEY;
  const productType = config.productType ?? 'subs';
  const nonConsumableIds = config.nonConsumableIds ?? [];
  const graceMs = config.gracePeriodMs ?? DEFAULT_GRACE_MS;
  const fallbackProducts = config.fallbackProducts ?? [];

  const finisher: Finisher = createFinisher({
    iap: config.iap,
    platform: config.platform,
    logger,
    isConsumable: config.isConsumable,
  });

  let entitlement: Entitlement = EMPTY_ENTITLEMENT;
  let lastProducts: RawProduct[] = [];
  let connectPromise: Promise<StoreAnswer<true>> | null = null;
  let subscriptions: { remove: () => void }[] = [];
  let hydrated = false;
  let storeError: { code?: string; message?: string } | null = null;

  const entitlementListeners = new Set<(e: Entitlement) => void>();
  const purchaseListeners = new Set<(o: PurchaseOutcome) => void>();

  function notify(): void {
    for (const listener of entitlementListeners) {
      try {
        listener(entitlement);
      } catch (error) {
        logger.error('[iap] entitlement listener threw', error);
      }
    }
  }

  function emitPurchase(outcome: PurchaseOutcome): void {
    for (const listener of purchaseListeners) {
      try {
        listener(outcome);
      } catch (error) {
        logger.error('[iap] purchase listener threw', error);
      }
    }
  }

  async function persist(next: Entitlement): Promise<void> {
    // Only a store answer or a transaction is worth writing down. Persisting
    // `unknown` would let a pre-answer state outlive the answer it replaced.
    if (!config.storage) return;
    if (next.status === 'unknown') return;
    try {
      await config.storage.setItem(storageKey, encodeRecord(next));
    } catch (error) {
      logger.warn('[iap] persisting the entitlement failed', error);
    }
  }

  function set(next: Entitlement): Entitlement {
    // `applyStoreAnswer` returns the previous object identity when the store
    // could not answer, so this is the single place that skips the write.
    if (next === entitlement) return entitlement;
    entitlement = next;
    void persist(next);
    notify();
    return entitlement;
  }

  function bindListeners(): void {
    if (subscriptions.length > 0) return;
    subscriptions.push(
      config.iap.purchaseUpdatedListener((purchase) => {
        /*
         * Purchases that do not settle on the `requestPurchase` promise arrive
         * ONLY here: Ask to Buy approvals, transactions replayed at launch, and
         * deferred Play payments. Grant first, then acknowledge — Play refunds a
         * purchase it has not seen acknowledged within three days.
         *
         * StoreKit replays spent transactions on `Transaction.updates` at every
         * launch, so the row has to be tested before it grants anything: a
         * subscription that lapsed months ago arrives here looking exactly like
         * a fresh one, and granting on it would overwrite a correct negative.
         */
        const grants = isEntitledRow(purchase, config.platform, clock.now());
        if (grants) {
          set(applyPurchase(purchase, clock));
          emitPurchase({
            status: 'purchased',
            productId: typeof purchase.productId === 'string' ? purchase.productId : '',
            purchase,
            proof: purchaseProof(purchase, config.platform),
          });
        } else {
          logger.warn('[iap] a replayed transaction granted nothing; acknowledging it');
        }
        // A spent transaction raises no event, so no caller can acknowledge it —
        // and the store replays it at every launch until it is finished.
        if (!grants || !config.deferFinish) {
          void finisher.finish(purchase).catch((error) => {
            logger.warn('[iap] finishing a store-delivered purchase failed', error);
          });
        }
      })
    );
    subscriptions.push(
      config.iap.purchaseErrorListener((error) => {
        const info = classifyStoreError(error);
        if (info.class === 'cancelled') {
          emitPurchase({ status: 'cancelled', productId: '' });
          return;
        }
        if (info.class === 'pending') {
          emitPurchase({ status: 'pending', productId: '', code: info.code });
          return;
        }
        logger.warn('[iap] purchase event failed', error);
        emitPurchase({
          status: 'failed',
          productId: '',
          code: info.code,
          message: info.message ?? 'Purchase failed.',
        });
      })
    );
  }

  /**
   * Drop a connection the store has stopped honouring.
   *
   * Play disconnects its billing client on its own schedule; every later call
   * then rejects with `service-disconnected`, and without this nothing ever
   * calls `initConnection` again for the life of the process — the user cannot
   * buy or refresh until the app is fully restarted. `bindListeners` is
   * idempotent, so reconnecting does not double-bind.
   */
  function noteStoreFailure(code: string | undefined): void {
    if (isUnavailableCode(code)) connectPromise = null;
  }

  function connect(): Promise<StoreAnswer<true>> {
    if (!connectPromise) {
      connectPromise = (async () => {
        // Bind before connecting: a replayed transaction can arrive while
        // `initConnection` is still in flight.
        bindListeners();
        const answer = await attempt(() => config.iap.initConnection());
        if (!answer.ok) {
          storeError = { code: answer.code, message: answer.message };
          // Let the next call retry a transient failure.
          connectPromise = null;
          return answer;
        }
        storeError = null;
        return { ok: true, value: true } as StoreAnswer<true>;
      })();
    }
    return connectPromise;
  }

  /**
   * Everything the store says this user owns. Subscriptions alone are one call;
   * one-time purchases only show up in `getAvailablePurchases`, and then, as in
   * restore, either answer proves a purchase but both must answer to disprove one.
   */
  async function queryOwned(): Promise<StoreAnswer<readonly EntitlementRow[]>> {
    const subscriptions = attempt(() =>
      config.iap.getActiveSubscriptions(config.productIds)
    );
    if (nonConsumableIds.length === 0) return subscriptions;
    const [active, available] = await Promise.all([
      subscriptions,
      attempt(() =>
        config.iap.getAvailablePurchases({ onlyIncludeActiveItemsIOS: true })
      ),
    ]);
    const rows: EntitlementRow[] = [
      ...(active.ok ? active.value : []),
      ...(available.ok
        ? available.value.filter((row) =>
            nonConsumableIds.includes(row.productId ?? '')
          )
        : []),
    ];
    const failure = !active.ok ? active : !available.ok ? available : null;
    const now = clock.now();
    if (failure && !rows.some((row) => isEntitledRow(row, config.platform, now))) {
      return failure;
    }
    return { ok: true, value: rows };
  }

  async function refreshEntitlement(): Promise<Entitlement> {
    const connected = await connect();
    if (!connected.ok) return entitlement;
    const answer = await queryOwned();
    storeError = answer.ok ? null : { code: answer.code, message: answer.message };
    if (!answer.ok) noteStoreFailure(answer.code);
    return set(applyStoreAnswer(entitlement, answer, config.platform, clock));
  }

  return {
    connect,

    async dispose() {
      for (const subscription of subscriptions) {
        try {
          subscription.remove();
        } catch (error) {
          logger.warn('[iap] removing a store listener failed', error);
        }
      }
      subscriptions = [];
      finisher.reset();
      connectPromise = null;
      hydrated = false;
      if (config.iap.endConnection) {
        await attempt(() => config.iap.endConnection!());
      }
    },

    async hydrate() {
      if (hydrated || !config.storage) return entitlement;
      hydrated = true;
      let raw: string | null = null;
      try {
        raw = await config.storage.getItem(storageKey);
      } catch (error) {
        logger.warn('[iap] reading the persisted entitlement failed', error);
        return entitlement;
      }
      const cached = decodeRecord(raw);
      if (cached === null) return entitlement;
      // A live store answer outranks disk; only seed while there is none.
      if (entitlement.status !== 'unknown') return entitlement;
      entitlement = applyLocalExpiry(cached, clock.now(), graceMs);
      notify();
      return entitlement;
    },

    refreshEntitlement,

    getEntitlement: () => entitlement,

    lastStoreError: () => storeError,

    subscribe(listener) {
      entitlementListeners.add(listener);
      return () => entitlementListeners.delete(listener);
    },

    onPurchaseEvent(listener) {
      purchaseListeners.add(listener);
      return () => purchaseListeners.delete(listener);
    },

    async getProducts() {
      const connected = await connect();
      if (!connected.ok) {
        return fallbackResult(fallbackProducts, {
          code: connected.code,
          message: connected.message,
        });
      }
      const result = await runFetchProducts({
        iap: config.iap,
        logger,
        productIds: config.productIds,
        productType,
        nonConsumableIds,
        fallbackProducts,
        mergeFallbacks: config.mergeFallbacks ?? false,
      });
      if (result.source === 'store') lastProducts = result.products;
      if (result.error) noteStoreFailure(result.error.code);
      return result;
    },

    async purchase(productId) {
      const connected = await connect();
      if (!connected.ok) {
        return {
          status: 'failed',
          productId,
          code: connected.code,
          message: connected.message ?? 'The store is unavailable.',
        };
      }
      const outcome = await runPurchase(
        {
          iap: config.iap,
          platform: config.platform,
          logger,
          finisher,
          productType,
          deferFinish: config.deferFinish,
          refreshEntitlement,
        },
        productId
      );
      if (outcome.status === 'purchased') {
        set(applyPurchase(outcome.purchase, clock));
      }
      if (outcome.status === 'failed') noteStoreFailure(outcome.code);
      return outcome;
    },

    async restore() {
      const connected = await connect();
      if (!connected.ok) {
        return {
          status: 'store-unavailable',
          code: connected.code,
          message: connected.message,
        };
      }
      const outcome = await runRestore({
        iap: config.iap,
        platform: config.platform,
        clock,
        logger,
        productIds: [...config.productIds, ...nonConsumableIds],
      });
      if (outcome.status === 'restored') set(outcome.entitlement);
      // `runRestore` reports this ONLY when both queries answered, so it is a
      // real negative and safe to write down. A partial failure arrives as
      // `store-unavailable` and must leave the entitlement alone.
      if (outcome.status === 'nothing-to-restore') {
        set(applyStoreAnswer(entitlement, { ok: true, value: [] }, config.platform, clock));
      }
      if (outcome.status === 'store-unavailable') noteStoreFailure(outcome.code);
      return outcome;
    },

    finish: (purchase) => finisher.finish(purchase),

    async checkIntroEligibility() {
      // Play exposes no equivalent probe, and `introOffer.ts` DOES read free
      // trial phases off an Android product. `false` here would promise no
      // trial to a user who has one; `null` says only that we cannot tell.
      if (config.platform.os !== 'ios') return null;
      if (!config.iap.isEligibleForIntroOfferIOS) return null;
      const groupId =
        config.subscriptionGroupId ??
        lastProducts.map((p) => getSubscriptionGroupId(p as never)).find(Boolean) ??
        null;
      if (!groupId) return null;
      const answer = await attempt(() =>
        config.iap.isEligibleForIntroOfferIOS!(groupId)
      );
      return answer.ok ? answer.value : null;
    },
  };
}
