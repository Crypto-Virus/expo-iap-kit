import type { RawRow, StorePort } from './ports';

/* eslint-disable @typescript-eslint/no-explicit-any */
type ExpoIapModule = Record<string, any>;

function rows(value: unknown): RawRow[] {
  if (Array.isArray(value)) return value.filter(Boolean) as RawRow[];
  return value && typeof value === 'object' ? [value as RawRow] : [];
}

/**
 * expo-iap 4.x reads a Play plan change as `purchaseToken` + a numeric
 * `replacementMode` (its JS defaults the mode to -1, which Play rejects);
 * 5.x reads only `subscriptionProductReplacementParams`. The core builds the
 * 5.x shape; 4.x gets WITH_TIME_PRORATION (1) at the update level instead.
 */
function forExpoIap4(request: any): unknown {
  const google = request?.request?.google;
  if (!google?.subscriptionProductReplacementParams) return request;
  const { subscriptionProductReplacementParams: _dropped, ...rest } = google;
  return { ...request, request: { google: { ...rest, replacementMode: 1 } } };
}

/**
 * Bind the core to a loaded expo-iap module (4.x or 5.x). The module is passed
 * in, never imported, so the core stays testable without a native module.
 */
export function createExpoIapPort(mod: ExpoIapModule, major: number): StorePort {
  const optional = <T>(name: string, bind: (fn: (...args: any[]) => any) => T): T | undefined =>
    typeof mod[name] === 'function' ? bind(mod[name]) : undefined;

  return {
    initConnection: () => mod.initConnection(),
    fetchProducts: async (skus, type) => rows(await mod.fetchProducts({ skus, type })),
    requestPurchase: async (request) => rows(await mod.requestPurchase(major < 5 ? forExpoIap4(request) : request)),
    finishTransaction: (purchase, consumable) => mod.finishTransaction({ purchase, isConsumable: consumable }),
    // iOS: `Transaction.currentEntitlements`; Android: subscriptions and in-app purchases.
    getAvailablePurchases: async () => rows(await mod.getAvailablePurchases({ onlyIncludeActiveItemsIOS: true })),
    getUnfinishedIOS: optional('getPendingTransactionsIOS', (fn) => async () => rows(await fn())),
    syncIOS: optional('syncIOS', (fn) => () => fn()),
    isEligibleForIntroOfferIOS: optional('isEligibleForIntroOfferIOS', (fn) => (group: string) => fn(group)),
    showManageSubscriptionsIOS: optional('showManageSubscriptionsIOS', (fn) => () => fn()),
    onPurchaseUpdated: (fn) => {
      const sub = mod.purchaseUpdatedListener(fn);
      return () => sub.remove();
    },
    onPurchaseError: (fn) => {
      const sub = mod.purchaseErrorListener(fn);
      return () => sub.remove();
    },
  };
}
