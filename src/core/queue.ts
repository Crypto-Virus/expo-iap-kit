import type { Logger, RawRow } from './ports';
import type { StoreTxn } from './rows';
import type { ProductType, StoragePort } from './types';

export interface QueueEntry {
  key: string;
  store: StoreTxn['store'];
  productId: string;
  type: ProductType;
  /** JWS or purchase token. Stays on the device: never logged, never in analytics. */
  proof: string;
  /** The stamp, else the account current when the store delivered it, else null (the current one at submit). */
  account: string | null;
  firstSeenAt: number;
  attempts: number;
  renewal: boolean | null;
  /** The store row itself: StoreKit's finish decodes a whole purchase, so a relaunch must still have it. */
  raw: RawRow;
  /** RevenuRat answered for good; only the store's finish is left. */
  done?: 'recorded' | 'refused';
  /** RevenuRat answered 202 (Google pending): no provisional grant. */
  pending?: boolean;
  queuedReported?: boolean;
}

/**
 * Unsent purchases, one storage slot, written before the first submit. No size
 * or age cap: dropping an entry loses a paid purchase.
 */
export function createQueue(storage: StoragePort, storageKey: string, logger: Logger) {
  const entries = new Map<string, QueueEntry>();
  let writing: Promise<void> = Promise.resolve();

  return {
    async load(): Promise<void> {
      try {
        const raw = await storage.getItem(storageKey);
        for (const entry of raw ? (JSON.parse(raw) as QueueEntry[]) : []) entries.set(entry.key, entry);
      } catch (error) {
        logger.warn('[iap] the purchase queue could not be read', error);
      }
    },
    get: (key: string) => entries.get(key),
    all: () => [...entries.values()],
    /** Upserted by key: a second delivery keeps the first entry (and its account), with the newest store row and proof. */
    put(entry: QueueEntry): QueueEntry {
      const existing = entries.get(entry.key);
      if (existing) {
        existing.raw = entry.raw;
        existing.proof = entry.proof;
        existing.account ??= entry.account;
        return existing;
      }
      entries.set(entry.key, entry);
      return entry;
    },
    delete: (key: string) => void entries.delete(key),
    /** Writes in call order, so a late write never restores a deleted entry. */
    save(): Promise<void> {
      const snapshot = JSON.stringify([...entries.values()]);
      writing = writing
        .then(() => storage.setItem(storageKey, snapshot))
        .catch((error) => logger.warn('[iap] the purchase queue could not be written', error));
      return writing;
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;
