import type {
  ClockPort,
  IapPort,
  LoggerPort,
  StoragePort,
  PlatformPort,
} from '../core/ports';
import type {
  RawActiveSubscription,
  RawProduct,
  RawPurchase,
} from '../core/types';

/**
 * Test doubles for the core's ports. Shipped under the `./testing` subpath so a
 * consumer can exercise its own purchase flow without a native module — the
 * whole point of the port boundary.
 */

export interface FakeClock extends ClockPort {
  advance(ms: number): void;
  set(ms: number): void;
}

export function createFakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    set: (ms) => {
      current = ms;
    },
  };
}

export interface MemoryStorage extends StoragePort {
  readonly data: Map<string, string>;
  failReads: boolean;
  failWrites: boolean;
}

export function createMemoryStorage(
  seed: Record<string, string> = {}
): MemoryStorage {
  const data = new Map<string, string>(Object.entries(seed));
  const storage: MemoryStorage = {
    data,
    failReads: false,
    failWrites: false,
    async getItem(key) {
      if (storage.failReads) throw new Error('storage read failed');
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      if (storage.failWrites) throw new Error('storage write failed');
      data.set(key, value);
    },
    async removeItem(key) {
      if (storage.failWrites) throw new Error('storage write failed');
      data.delete(key);
    },
  };
  return storage;
}

export interface RecordingLogger extends LoggerPort {
  readonly warnings: { message: string; error?: unknown }[];
  readonly errors: { message: string; error?: unknown }[];
}

export function createRecordingLogger(): RecordingLogger {
  const logger: RecordingLogger = {
    warnings: [],
    errors: [],
    warn: (message, error) => {
      logger.warnings.push({ message, error });
    },
    error: (message, error) => {
      logger.errors.push({ message, error });
    },
  };
  return logger;
}

export const iosPlatform: PlatformPort = { os: 'ios' };
export const androidPlatform: PlatformPort = { os: 'android' };

type Answer<T> = T | Error | (() => Promise<T>);

export interface FakeIapScript {
  initConnection?: Answer<boolean>;
  products?: Answer<RawProduct[]>;
  purchase?: Answer<RawPurchase | RawPurchase[] | null>;
  finish?: Answer<unknown>;
  availablePurchases?: Answer<RawPurchase[]>;
  activeSubscriptions?: Answer<RawActiveSubscription[]>;
  restore?: Answer<unknown>;
  introEligible?: Answer<boolean>;
  /** Omit `restorePurchases` / `isEligibleForIntroOfferIOS` from the port. */
  omit?: ('restorePurchases' | 'isEligibleForIntroOfferIOS' | 'endConnection')[];
}

export interface FakeIapPort extends IapPort {
  readonly calls: Record<string, number>;
  readonly args: Record<string, unknown[]>;
  /** Deliver a transaction through `purchaseUpdatedListener`. */
  emitPurchase(purchase: RawPurchase): void;
  emitError(error: unknown): void;
  readonly listenerCount: number;
  script: FakeIapScript;
}

function resolve<T>(answer: Answer<T> | undefined, fallback: T): Promise<T> {
  if (answer === undefined) return Promise.resolve(fallback);
  if (answer instanceof Error) return Promise.reject(answer);
  if (typeof answer === 'function') return (answer as () => Promise<T>)();
  return Promise.resolve(answer);
}

export function createFakeIapPort(script: FakeIapScript = {}): FakeIapPort {
  const calls: Record<string, number> = {};
  const args: Record<string, unknown[]> = {};
  const purchaseListeners = new Set<(p: RawPurchase) => void>();
  const errorListeners = new Set<(e: unknown) => void>();
  const omit = new Set(script.omit ?? []);

  function record(name: string, payload?: unknown): void {
    calls[name] = (calls[name] ?? 0) + 1;
    if (payload !== undefined) {
      (args[name] ??= []).push(payload);
    }
  }

  const port = {
    calls,
    args,
    script,
    get listenerCount() {
      return purchaseListeners.size + errorListeners.size;
    },
    emitPurchase(purchase: RawPurchase) {
      for (const listener of [...purchaseListeners]) listener(purchase);
    },
    emitError(error: unknown) {
      for (const listener of [...errorListeners]) listener(error);
    },

    initConnection() {
      record('initConnection');
      return resolve(port.script.initConnection, true);
    },
    fetchProducts(params: { skus: string[]; type?: 'subs' | 'in-app' }) {
      record('fetchProducts', params);
      return resolve<RawProduct[]>(port.script.products, []);
    },
    requestPurchase(params: unknown) {
      record('requestPurchase', params);
      return resolve<RawPurchase | RawPurchase[] | null>(
        port.script.purchase,
        null
      );
    },
    finishTransaction(params: { purchase: RawPurchase; isConsumable?: boolean }) {
      record('finishTransaction', params);
      return resolve<unknown>(port.script.finish, undefined);
    },
    getAvailablePurchases(params?: unknown) {
      record('getAvailablePurchases', params ?? null);
      return resolve<RawPurchase[]>(port.script.availablePurchases, []);
    },
    getActiveSubscriptions(skus?: string[]) {
      record('getActiveSubscriptions', skus ?? null);
      return resolve<RawActiveSubscription[]>(
        port.script.activeSubscriptions,
        []
      );
    },
    purchaseUpdatedListener(listener: (p: RawPurchase) => void) {
      record('purchaseUpdatedListener');
      purchaseListeners.add(listener);
      return { remove: () => purchaseListeners.delete(listener) };
    },
    purchaseErrorListener(listener: (e: unknown) => void) {
      record('purchaseErrorListener');
      errorListeners.add(listener);
      return { remove: () => errorListeners.delete(listener) };
    },
  } as FakeIapPort;

  if (!omit.has('endConnection')) {
    port.endConnection = () => {
      record('endConnection');
      return Promise.resolve(true);
    };
  }
  if (!omit.has('restorePurchases')) {
    port.restorePurchases = () => {
      record('restorePurchases');
      return resolve<unknown>(port.script.restore, undefined);
    };
  }
  if (!omit.has('isEligibleForIntroOfferIOS')) {
    port.isEligibleForIntroOfferIOS = (groupId: string) => {
      record('isEligibleForIntroOfferIOS', groupId);
      return resolve<boolean>(port.script.introEligible, true);
    };
  }

  return port;
}

/** A store error shaped the way expo-iap rejects: a code plus a message. */
export function storeError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}
