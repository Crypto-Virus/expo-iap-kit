import type { RawRow } from '../core/ports';
import { playTxn } from './fakes';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The expo-iap 4.3.1 JS module on Android (openiap-google 2.2.1), for `createExpoIapPort(mod, 4)`, with the
 * three behaviours the kit has to survive:
 * - `finishTransaction({isConsumable: true})` calls `consumePurchaseAndroid`, which resolves
 *   `{responseCode: 0}` whatever Play answered: openiap's `consumeAsync` resumes `false` on a failure and
 *   expo-iap never reads it. The next `consumeFails` consumes resolve and consume nothing.
 * - `requestPurchase` of a product Play still holds (an in-app product until it is consumed) rejects with
 *   ITEM_ALREADY_OWNED (`already-owned`), also sent to the error listener.
 * - `getAvailablePurchases` is `queryPurchasesAsync`: every purchase Play holds. openiap-google 2.2.1's queryPurchases
 *   resolves an empty list instead of throwing when the BillingClient is null or Play answers an error code: the next
 *   `queryFails` calls resolve `[]` whatever Play holds.
 */
export interface FakeExpoIap4Android {
  module: Record<string, (...args: any[]) => any>;
  products: RawRow[];
  /** What Play holds: unconsumed in-app purchases and subscriptions. */
  owned: RawRow[];
  consumeFails: number;
  /** The next `queryFails` `getAvailablePurchases` calls resolve `[]` (Play didn't answer). */
  queryFails: number;
  /** Tokens passed to `consumePurchaseAndroid`, whether or not Play consumed them. */
  consumeCalls: string[];
  /** A purchase this app never heard of (another phone, a delivery while it was closed): held by Play, no listener. */
  buyElsewhere(productId: string, extra?: RawRow): RawRow;
}

export function createFakeExpoIap4Android(products: RawRow[]): FakeExpoIap4Android {
  const updated = new Set<(row: RawRow) => void>();
  const errors = new Set<(error: unknown) => void>();
  const listener = <T>(set: Set<T>, fn: T) => (set.add(fn), { remove: () => void set.delete(fn) });

  const fake: FakeExpoIap4Android = {
    products,
    owned: [],
    consumeFails: 0,
    queryFails: 0,
    consumeCalls: [],
    buyElsewhere(productId, extra = {}) {
      const row = playTxn(productId, { autoRenewingAndroid: false, ...extra });
      fake.owned.push(row);
      return row;
    },
    module: {
      initConnection: async () => true,
      fetchProducts: async ({ skus }: { skus: string[] }) => fake.products.filter((p) => skus.includes(String(p.id))),
      requestPurchase: async ({ request }: { request: { google: RawRow } }) => {
        const google = request.google;
        const sku = String((google.skus as string[])[0]);
        if (fake.owned.some((p) => p.productId === sku)) {
          const error = Object.assign(new Error('Item already owned'), { code: 'already-owned', productId: sku, platform: 'android' });
          errors.forEach((fn) => fn(error));
          throw error;
        }
        const stamp = google.obfuscatedAccountId ? { obfuscatedAccountIdAndroid: google.obfuscatedAccountId } : {};
        const row = playTxn(sku, { autoRenewingAndroid: false, ...stamp });
        fake.owned.push(row);
        updated.forEach((fn) => fn(row));
        return [row];
      },
      // expo-iap 4.3.1 src/index.ts: Android consumes or acknowledges by token and returns nothing.
      finishTransaction: async ({ purchase, isConsumable }: { purchase: RawRow; isConsumable?: boolean }) => {
        const token = String(purchase.purchaseToken);
        if (isConsumable) await fake.module.consumePurchaseAndroid(token);
        else await fake.module.acknowledgePurchaseAndroid(token);
      },
      consumePurchaseAndroid: async (token: string) => {
        fake.consumeCalls.push(token);
        if (fake.consumeFails > 0) fake.consumeFails -= 1;
        else fake.owned = fake.owned.filter((p) => p.purchaseToken !== token);
        return { responseCode: 0, purchaseToken: token };
      },
      acknowledgePurchaseAndroid: async (token: string) => {
        fake.owned = fake.owned.map((p) => (p.purchaseToken === token ? { ...p, isAcknowledgedAndroid: true } : p));
        return { responseCode: 0, purchaseToken: token };
      },
      getAvailablePurchases: async () => {
        if (fake.queryFails > 0) {
          fake.queryFails -= 1;
          return [];
        }
        return fake.owned.map((p) => ({ ...p }));
      },
      purchaseUpdatedListener: (fn: (row: RawRow) => void) => listener(updated, fn),
      purchaseErrorListener: (fn: (error: unknown) => void) => listener(errors, fn),
    },
  };
  return fake;
}
