import type { IapPort, LoggerPort, PlatformPort } from './ports';
import type { RawPurchase } from './types';

export function nonEmpty(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** Stable identity for a transaction across the promise and the event that both carry it. */
export function finishKeyOf(purchase: RawPurchase | null | undefined): string | null {
  if (!purchase) return null;
  return (
    nonEmpty(purchase.id) ??
    nonEmpty(purchase.purchaseToken) ??
    nonEmpty(purchase.transactionId)
  );
}

/**
 * Android acknowledges with the purchase token and never has a transaction id
 * for free trials, license testers, or promo redemptions — gating on one there
 * means Play auto-refunds the purchase after three days.
 */
export function canFinish(
  purchase: RawPurchase | null | undefined,
  platform: PlatformPort
): boolean {
  if (!purchase) return false;
  if (platform.os === 'android') return nonEmpty(purchase.purchaseToken) !== null;
  // '0' is the placeholder id on replayed/expired StoreKit sandbox transactions.
  if (purchase.transactionId === '0') return false;
  return finishKeyOf(purchase) !== null;
}

export interface Finisher {
  finish(purchase: RawPurchase): Promise<void>;
  has(key: string): boolean;
  reset(): void;
}

/**
 * Acknowledge transactions exactly once. The key is recorded only AFTER the
 * store accepts, so a finish that failed stays retryable on the next event
 * carrying the same purchase.
 */
export function createFinisher(deps: {
  iap: IapPort;
  platform: PlatformPort;
  logger: LoggerPort;
  isConsumable?: boolean;
}): Finisher {
  const done = new Set<string>();

  return {
    has: (key) => done.has(key),
    reset: () => done.clear(),
    async finish(purchase) {
      const key = finishKeyOf(purchase);
      if (key === null) {
        deps.logger.warn(
          '[iap] refusing to finish a purchase with no id, token, or transaction id'
        );
        return;
      }
      if (done.has(key)) return;
      if (!canFinish(purchase, deps.platform)) return;
      await deps.iap.finishTransaction({
        purchase,
        isConsumable: deps.isConsumable ?? false,
      });
      done.add(key);
    },
  };
}
