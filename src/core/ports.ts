import type {
  RawActiveSubscription,
  RawProduct,
  RawPurchase,
} from './types';

export type Unsubscribe = () => void;

/**
 * The store surface the core needs. `createExpoIapPort` binds it to expo-iap;
 * tests bind it to a fake. Optional members are the calls that do not exist in
 * every expo-iap version — the core feature-detects rather than assuming.
 */
export interface IapPort {
  initConnection(): Promise<boolean>;
  endConnection?(): Promise<unknown>;
  fetchProducts(params: {
    skus: string[];
    type?: 'subs' | 'in-app';
  }): Promise<RawProduct[]>;
  requestPurchase(
    params: unknown
  ): Promise<RawPurchase | RawPurchase[] | null | void>;
  finishTransaction(params: {
    purchase: RawPurchase;
    isConsumable?: boolean;
  }): Promise<unknown>;
  getAvailablePurchases(params?: unknown): Promise<RawPurchase[]>;
  getActiveSubscriptions(skus?: string[]): Promise<RawActiveSubscription[]>;
  /** iOS `syncIOS()` under the hood; resolves void. Its absence is not a failure. */
  restorePurchases?(): Promise<unknown>;
  isEligibleForIntroOfferIOS?(groupId: string): Promise<boolean>;
  purchaseUpdatedListener(
    listener: (purchase: RawPurchase) => void
  ): { remove: () => void };
  purchaseErrorListener(listener: (error: unknown) => void): {
    remove: () => void;
  };
}

export interface StoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface ClockPort {
  now(): number;
}

export interface PlatformPort {
  os: 'ios' | 'android' | 'other';
}

export interface LoggerPort {
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export const systemClock: ClockPort = {
  now: () => Date.now(),
};

export const silentLogger: LoggerPort = {
  warn: () => {},
  error: () => {},
};

export const consoleLogger: LoggerPort = {
  warn: (message, error) => console.warn(message, error),
  error: (message, error) => console.error(message, error),
};

/** Thrown by `nullIapPort` so `classifyStoreError` reports `unavailable`. */
export class StoreUnavailableError extends Error {
  readonly code = 'iap-not-available';
  constructor(message = 'In-app purchases are not available.') {
    super(message);
    this.name = 'StoreUnavailableError';
  }
}

/**
 * The store when there is no store: Expo Go, a simulator without StoreKit, or a
 * build with purchases switched off. Every call reports "could not answer", so
 * the core holds `unknown` rather than writing down a negative entitlement.
 */
export const nullIapPort: IapPort = {
  initConnection: () => Promise.reject(new StoreUnavailableError()),
  fetchProducts: () => Promise.reject(new StoreUnavailableError()),
  requestPurchase: () => Promise.reject(new StoreUnavailableError()),
  finishTransaction: () => Promise.reject(new StoreUnavailableError()),
  getAvailablePurchases: () => Promise.reject(new StoreUnavailableError()),
  getActiveSubscriptions: () => Promise.reject(new StoreUnavailableError()),
  purchaseUpdatedListener: () => ({ remove: () => {} }),
  purchaseErrorListener: () => ({ remove: () => {} }),
};
