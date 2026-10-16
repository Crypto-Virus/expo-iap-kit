import { nonEmpty } from './finish';
import type { PlatformPort } from './ports';
import type { EntitlementRow, PurchaseProof } from './types';

/**
 * The proof a row carries, or null when it carries none.
 *
 * expo-iap 3.4.x and 4.x put the StoreKit JWS in the unified `purchaseToken` on
 * iOS; `jwsRepresentationIOS` wins where an older row still has it. Both
 * `getActiveSubscriptions` and `getAvailablePurchases` rows carry the token.
 */
export function purchaseProof(
  row: EntitlementRow | null | undefined,
  platform: PlatformPort
): PurchaseProof | null {
  if (!row) return null;
  const productId = nonEmpty(row.productId);
  const transactionId = nonEmpty(row.transactionId);

  if (platform.os === 'ios') {
    const signedTransaction =
      nonEmpty(row.jwsRepresentationIOS) ?? nonEmpty(row.purchaseToken);
    if (signedTransaction === null) return null;
    return {
      platform: 'ios',
      productId,
      transactionId,
      signedTransaction,
      purchaseToken: null,
    };
  }

  if (platform.os === 'android') {
    const purchaseToken = nonEmpty(row.purchaseToken);
    if (purchaseToken === null) return null;
    return {
      platform: 'android',
      productId,
      transactionId,
      signedTransaction: null,
      purchaseToken,
    };
  }

  return null;
}

/**
 * Proofs for many rows, one per token. Restore pools `getActiveSubscriptions`
 * with `getAvailablePurchases`, so the same transaction usually arrives twice.
 */
export function purchaseProofs(
  rows: readonly EntitlementRow[],
  platform: PlatformPort
): PurchaseProof[] {
  const seen = new Set<string>();
  const proofs: PurchaseProof[] = [];
  for (const row of rows) {
    const proof = purchaseProof(row, platform);
    if (!proof) continue;
    const token = proof.signedTransaction ?? proof.purchaseToken ?? '';
    if (seen.has(token)) continue;
    seen.add(token);
    proofs.push(proof);
  }
  return proofs;
}
