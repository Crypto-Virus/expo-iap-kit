import type { StoragePort } from './types';

/** A store row as expo-iap 4.x/5.x hands it over, read structurally. */
export type RawRow = Record<string, unknown>;

/**
 * The store surface the core needs. `createExpoIapPort` binds it to expo-iap;
 * tests bind it to a fake. Optional members are iOS-only calls.
 */
export interface StorePort {
  initConnection(): Promise<unknown>;
  fetchProducts(skus: string[], type: 'subs' | 'in-app'): Promise<RawRow[]>;
  /** The expo-iap `{type, request}` object the core built. Resolves the rows it settled (often none). */
  requestPurchase(request: unknown): Promise<RawRow[]>;
  /** Apple `finish()`; Play consume (`consumable`) or acknowledge. */
  finishTransaction(purchase: RawRow, consumable: boolean): Promise<unknown>;
  /** iOS `Transaction.currentEntitlements`; Play `queryPurchasesAsync` (subs + in-app). */
  getAvailablePurchases(): Promise<RawRow[]>;
  /** iOS `Transaction.unfinished`. */
  getUnfinishedIOS?(): Promise<RawRow[]>;
  /** iOS `AppStore.sync()` (may ask for the Apple ID password). */
  syncIOS?(): Promise<unknown>;
  isEligibleForIntroOfferIOS?(groupId: string): Promise<boolean>;
  showManageSubscriptionsIOS?(): Promise<unknown>;
  onPurchaseUpdated(fn: (row: RawRow) => void): () => void;
  onPurchaseError(fn: (error: unknown) => void): () => void;
}

/** `fetch` as the kit calls it (Hermes and Bun both provide it). */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface Logger {
  warn(message: string, error?: unknown): void;
}

/** Everything impure the core uses. The RN entry fills it; tests pass fakes. */
export interface PurchasesDeps {
  /** `null` selects the stub (kill switch, Expo Go, no native module). */
  store: StorePort | null;
  os: 'ios' | 'android';
  storage: StoragePort;
  fetch: Fetch;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Called on every background → active transition. */
  onForeground(fn: () => void): void;
  openUrl(url: string): Promise<boolean>;
  /** Android application id, for Play's subscription page. */
  packageName: string | null;
  logger: Logger;
}

export function memoryStorage(): StoragePort {
  const data = new Map<string, string>();
  return {
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => void data.set(key, value),
    removeItem: async (key) => void data.delete(key),
  };
}
