import { classifyStoreError } from './errors';
import type { Finisher } from './finish';
import type { IapPort, LoggerPort, PlatformPort } from './ports';
import { purchaseProof } from './proof';
import type { PurchaseOutcome, RawPurchase } from './types';

export interface PurchaseDeps {
  iap: IapPort;
  platform: PlatformPort;
  logger: LoggerPort;
  finisher: Finisher;
  productType: 'subs' | 'in-app';
  /** Leave the transaction unacknowledged for the caller to finish once its own
   *  side effect (a server grant, a local write) has succeeded. */
  deferFinish?: boolean;
  /** Called for `already-owned` so the caller learns what the user actually has. */
  refreshEntitlement: () => Promise<unknown>;
}

/**
 * Build the request payload. `apple` / `google` are the canonical keys in both
 * expo-iap 3.4.x and 4.x; `ios` / `android` are deprecated aliases. Exactly one
 * key is set — expo-iap validates the platform block it selects, and an
 * `undefined` sibling key trips that validation in some versions.
 */
export function purchaseRequestFor(
  productId: string,
  platform: PlatformPort,
  productType: 'subs' | 'in-app' = 'subs'
): unknown {
  const request =
    platform.os === 'android'
      ? { google: { skus: [productId] } }
      : {
          apple: {
            sku: productId,
            // We acknowledge deliberately in `finish.ts`; letting StoreKit
            // auto-finish loses the transaction before entitlement is recorded.
            andDangerouslyFinishTransactionAutomatically: false,
          },
        };
  return { request, type: productType };
}

/**
 * One purchase attempt, reported as exactly one outcome.
 *
 * The four outcomes exist because they need four different responses: a
 * cancellation is silent, a pending purchase must not be celebrated OR alerted,
 * an already-owned product means refresh and move on, and only a real failure
 * is worth showing the user.
 */
export async function runPurchase(
  deps: PurchaseDeps,
  productId: string
): Promise<PurchaseOutcome> {
  let raw: RawPurchase | RawPurchase[] | null | void;
  try {
    raw = await deps.iap.requestPurchase(
      purchaseRequestFor(productId, deps.platform, deps.productType)
    );
  } catch (error) {
    const info = classifyStoreError(error);
    switch (info.class) {
      case 'cancelled':
        return { status: 'cancelled', productId };
      case 'pending':
        return { status: 'pending', productId, code: info.code };
      case 'already-owned':
        await deps.refreshEntitlement();
        return { status: 'already-owned', productId };
      default:
        deps.logger.warn('[iap] purchase failed', error);
        return {
          status: 'failed',
          productId,
          code: info.code,
          message: info.message ?? 'Purchase failed.',
        };
    }
  }

  const settled = Array.isArray(raw) ? raw[0] : raw;
  if (!settled) {
    /*
     * expo-iap 4 documents the return value as the DISPATCHED request and routes
     * the transaction to `purchaseUpdatedListener`; iOS Ask to Buy settles
     * nothing until a parent approves. No transaction is not a sale — but it is
     * not a failure either, and alerting here produces duplicate requests.
     */
    return { status: 'pending', productId };
  }

  try {
    if (!deps.deferFinish) await deps.finisher.finish(settled);
  } catch (error) {
    // The entitlement is real either way; an unacknowledged transaction is
    // replayed by the store and finished by the listener.
    deps.logger.warn('[iap] finishing a settled purchase failed', error);
  }

  return {
    status: 'purchased',
    productId,
    purchase: settled,
    proof: purchaseProof(settled, deps.platform),
  };
}
