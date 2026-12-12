import type { RawRow } from './ports';
import type { StoreTxn } from './rows';
import type { ProductType } from './types';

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
export function createQueue(write: (json: string) => Promise<void>) {
  const entries = new Map<string, QueueEntry>();

  return {
    load(saved: unknown): void {
      if (Array.isArray(saved)) for (const entry of saved as QueueEntry[]) if (entry?.key) entries.set(entry.key, entry);
    },
    get: (key: string) => entries.get(key),
    all: () => [...entries.values()],
    /** Upserted by key: a second delivery keeps the first entry (and its account), with the newest store row and proof. */
    put(entry: QueueEntry): void {
      const existing = entries.get(entry.key);
      if (!existing) return void entries.set(entry.key, entry);
      existing.raw = entry.raw;
      existing.proof = entry.proof;
      existing.account ??= entry.account;
    },
    delete: (key: string) => void entries.delete(key),
    save: () => write(JSON.stringify([...entries.values()])),
  };
}
