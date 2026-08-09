import type { IapPort } from './ports';
import type { RawActiveSubscription, RawProduct, RawPurchase } from './types';

/**
 * The slice of expo-iap the core uses. Every member listed here is a
 * module-level export in both 3.4.9 and 4.7.2; the optional ones are
 * feature-detected because they moved or were added between versions.
 */
export interface ExpoIapModuleLike {
  initConnection: () => Promise<boolean>;
  endConnection?: () => Promise<unknown>;
  fetchProducts: (params: {
    skus: string[];
    type?: string;
  }) => Promise<unknown>;
  requestPurchase: (params: unknown) => Promise<unknown>;
  finishTransaction: (params: {
    purchase: unknown;
    isConsumable?: boolean;
  }) => Promise<unknown>;
  getAvailablePurchases: (params?: unknown) => Promise<unknown>;
  getActiveSubscriptions: (skus?: string[]) => Promise<unknown>;
  restorePurchases?: () => Promise<unknown>;
  isEligibleForIntroOfferIOS?: (groupId: string) => Promise<boolean>;
  purchaseUpdatedListener: (listener: (purchase: never) => void) => {
    remove: () => void;
  };
  purchaseErrorListener: (listener: (error: never) => void) => {
    remove: () => void;
  };
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Bind the core to a loaded expo-iap module. The module is passed IN rather than
 * imported, so this file — and everything that depends on it — stays free of a
 * native module and testable in a plain runtime.
 */
export function createExpoIapPort(mod: ExpoIapModuleLike): IapPort {
  const port: IapPort = {
    initConnection: () => mod.initConnection(),
    fetchProducts: async (params) =>
      asArray<RawProduct>(
        await mod.fetchProducts({ skus: params.skus, type: params.type ?? 'subs' })
      ),
    requestPurchase: (params) =>
      mod.requestPurchase(params) as Promise<RawPurchase | RawPurchase[] | null>,
    finishTransaction: (params) =>
      mod.finishTransaction({
        purchase: params.purchase,
        isConsumable: params.isConsumable,
      }),
    getAvailablePurchases: async (params) =>
      asArray<RawPurchase>(await mod.getAvailablePurchases(params)),
    getActiveSubscriptions: async (skus) =>
      asArray<RawActiveSubscription>(await mod.getActiveSubscriptions(skus)),
    purchaseUpdatedListener: (listener) =>
      mod.purchaseUpdatedListener(listener as never),
    purchaseErrorListener: (listener) =>
      mod.purchaseErrorListener(listener as never),
  };

  if (typeof mod.endConnection === 'function') {
    port.endConnection = () => mod.endConnection!();
  }
  if (typeof mod.restorePurchases === 'function') {
    port.restorePurchases = () => mod.restorePurchases!();
  }
  if (typeof mod.isEligibleForIntroOfferIOS === 'function') {
    port.isEligibleForIntroOfferIOS = (groupId) =>
      mod.isEligibleForIntroOfferIOS!(groupId);
  }

  return port;
}
