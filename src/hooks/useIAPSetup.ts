import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadExpoIapPort } from '../adapters/expoIapModule';
import { rnPlatform } from '../adapters/reactNativePlatform';
import { createIapCore, type IapCore } from '../core/createIapCore';
import {
  nullIapPort,
  type ClockPort,
  type IapPort,
  type LoggerPort,
  type StoragePort,
} from '../core/ports';
import type { PurchaseOutcome, RawProduct } from '../core/types';
import { useSubscription } from '../store/useSubscription';
import { isExpoGo } from '../utils/isExpoGo';

export interface UseIAPSetupConfig {
  productIds: string[];
  /** Leave the transaction unacknowledged until `finishTransaction` is called. */
  deferFinish?: boolean;
  /** Off means no store is touched at all — no module load, no connection. */
  enabled?: boolean;
  productType?: 'subs' | 'in-app';
  /** One-time purchases (a lifetime unlock) sold beside `productIds`. */
  nonConsumableIds?: string[];
  isConsumable?: boolean;
  /** Shipped prices used when the store cannot answer. Not merged into
   *  `products` unless `mergeFallbacks` is set. */
  fallbackProducts?: RawProduct[];
  mergeFallbacks?: boolean;
  /** Injection seams — supply fakes to drive this hook without a native module. */
  iapPort?: IapPort;
  clock?: ClockPort;
  logger?: LoggerPort;
  storage?: StoragePort;
  storageKey?: string;
  onPurchaseSuccess?: (
    purchase: any,
    finishTransaction: (purchase: any) => Promise<void>
  ) => void | Promise<void>;
  onPurchaseError?: (error: { code?: string; message?: string }) => void;
  /** Ask to Buy awaiting approval, or a deferred Play payment. Not a failure. */
  onPurchasePending?: (info: { code?: string }) => void;
  onRestoreSuccess?: (purchases: any[]) => void;
  /** The store could not answer. Never report this as "no purchase found". */
  onRestoreError?: (error?: { code?: string; message?: string }) => void;
  onNoSubscriptionFound?: () => void;
  onSubscriptionExpired?: () => void;
  onStoreUnavailable?: (error: { code?: string; message?: string }) => void;
  onProductsError?: (error: { code?: string; message?: string }) => void;
}

export interface UseIAPSetupReturn {
  connected: boolean;
  products: any[];
  restorePurchases: () => Promise<void>;
  requestPurchase: ((options: any) => Promise<any>) | null;
  finishTransaction: (purchase: any) => Promise<void>;
  isSubscribed: boolean;
}

/**
 * Bind the headless core to the zustand store and the legacy callback surface.
 *
 * Every hook here runs unconditionally. Expo Go and `enabled: false` swap in
 * `nullIapPort` instead of returning early, because a conditional early return
 * ahead of `useRef`/`useState` changes the hook order between renders.
 */
export function useIAPSetup(config: UseIAPSetupConfig): UseIAPSetupReturn {
  const {
    productIds,
    enabled = true,
    iapPort,
  } = config;

  const {
    setEntitlement,
    setLoading,
    setProductsResult,
    setStoreUnavailable,
    setCurrentPurchase,
    setEligibleForIntro,
    products,
    isSubscribed,
  } = useSubscription();

  // Latest callbacks without re-running the setup effect. Seeded at mount so the
  // first effect pass already sees the caller's handlers.
  const configRef = useRef(config);
  useEffect(() => {
    configRef.current = config;
  });

  // Either list changing rebuilds the core.
  const idsKey = [...productIds, '', ...(config.nonConsumableIds ?? [])].join(
    '\u0000'
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const ids = useMemo(() => productIds, [idsKey]);

  const [core, setCore] = useState<IapCore | null>(null);
  const [port, setPort] = useState<IapPort | null>(null);
  const [connected, setConnected] = useState(false);

  /*
   * Only the identity of the store, the product list, and the enabled flag may
   * rebuild the core. Everything else is read from `configRef` at construction:
   * an inline `fallbackProducts={[...]}` prop would otherwise tear down and
   * rebind the store listeners on every parent render.
   */
  useEffect(() => {
    let disposed = false;
    let built: IapCore | null = null;

    void (async () => {
      let resolved: IapPort;
      if (!enabled || isExpoGo) {
        resolved = nullIapPort;
      } else if (iapPort) {
        resolved = iapPort;
      } else {
        try {
          resolved = await loadExpoIapPort();
        } catch {
          resolved = nullIapPort;
        }
      }
      if (disposed) return;

      const current = configRef.current;
      built = createIapCore({
        iap: resolved,
        platform: rnPlatform,
        productIds: ids,
        productType: current.productType ?? 'subs',
        nonConsumableIds: current.nonConsumableIds ?? [],
        isConsumable: current.isConsumable ?? false,
        deferFinish: current.deferFinish ?? false,
        mergeFallbacks: current.mergeFallbacks ?? false,
        fallbackProducts: current.fallbackProducts ?? [],
        clock: current.clock,
        logger: current.logger,
        storage: current.storage,
        storageKey: current.storageKey,
      });
      setPort(resolved);
      setCore(built);
    })();

    return () => {
      disposed = true;
      void built?.dispose();
    };
  }, [ids, enabled, iapPort]);

  const handleOutcome = useCallback(
    (outcome: PurchaseOutcome, finish: (purchase: any) => Promise<void>) => {
      const handlers = configRef.current;
      switch (outcome.status) {
        case 'purchased':
          setCurrentPurchase(outcome.purchase as never);
          setLoading(false);
          void handlers.onPurchaseSuccess?.(outcome.purchase, finish);
          return;
        case 'cancelled':
          setLoading(false);
          handlers.onPurchaseError?.({ code: 'user-cancelled' });
          return;
        case 'pending':
          setLoading(false);
          handlers.onPurchasePending?.({ code: outcome.code });
          return;
        case 'already-owned':
          setLoading(false);
          return;
        case 'failed':
          setLoading(false);
          handlers.onPurchaseError?.({
            code: outcome.code,
            message: outcome.message,
          });
      }
    },
    [setCurrentPurchase, setLoading]
  );

  const finishTransaction = useCallback(
    async (purchase: any) => {
      if (!core) return;
      await core.finish(purchase);
    },
    [core]
  );

  useEffect(() => {
    if (!core) return;
    let cancelled = false;

    const offEntitlement = core.subscribe((entitlement) => {
      setEntitlement(entitlement);
    });
    const offPurchase = core.onPurchaseEvent((outcome) => {
      handleOutcome(outcome, finishTransaction);
    });

    void (async () => {
      setLoading(true);
      await core.hydrate();
      const answer = await core.connect();
      if (cancelled) return;

      setConnected(answer.ok);
      setStoreUnavailable(!answer.ok);

      // Two independent round-trips. Products are fetched even when the store
      // is out: `getProducts` cannot reject and reports `source: 'fallback'`,
      // and a paywall with fallback copy converts where a blank one never does.
      const [result] = await Promise.all([
        core.getProducts(),
        answer.ok ? core.refreshEntitlement() : undefined,
      ]);
      if (cancelled) return;
      setProductsResult(result);

      if (!answer.ok) {
        setLoading(false);
        configRef.current.onStoreUnavailable?.({
          code: answer.code,
          message: answer.message,
        });
        return;
      }
      if (result.error) configRef.current.onProductsError?.(result.error);

      const eligible = await core.checkIntroEligibility();
      if (cancelled) return;
      // `null` means undetermined. Writing `false` here promises no trial to a
      // user who is entitled to one.
      setEligibleForIntro(eligible);
      setLoading(false);
    })();

    return () => {
      cancelled = true;
      offEntitlement();
      offPurchase();
    };
  }, [
    core,
    handleOutcome,
    finishTransaction,
    setEntitlement,
    setLoading,
    setProductsResult,
    setStoreUnavailable,
    setEligibleForIntro,
  ]);

  const restorePurchases = useCallback(async () => {
    const handlers = configRef.current;
    if (!core) {
      handlers.onRestoreError?.();
      return;
    }
    const wasSubscribed = useSubscription.getState().isSubscribed;
    setLoading(true);
    const outcome = await core.restore();
    setLoading(false);

    if (outcome.status === 'restored') {
      handlers.onRestoreSuccess?.(outcome.purchases);
      return;
    }
    if (outcome.status === 'store-unavailable') {
      setStoreUnavailable(true);
      handlers.onRestoreError?.({ code: outcome.code, message: outcome.message });
      return;
    }
    // The store answered and there is nothing to restore. Only a user who was
    // subscribed a moment ago has actually lapsed.
    if (wasSubscribed) handlers.onSubscriptionExpired?.();
    else handlers.onNoSubscriptionFound?.();
  }, [core, setLoading, setStoreUnavailable]);

  /** Raw pass-through: callers drive expo-iap's own request shape. */
  const requestPurchase = useMemo(() => {
    if (!port || port === nullIapPort) return null;
    return (options: any) => port.requestPurchase(options) as Promise<any>;
  }, [port]);

  return {
    connected,
    products,
    restorePurchases,
    requestPurchase,
    finishTransaction,
    isSubscribed,
  };
}
