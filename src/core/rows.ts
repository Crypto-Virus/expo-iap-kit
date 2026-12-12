import type { RawRow } from './ports';
import type { StoreName } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A compact JWS: three base64url segments. */
const JWS = /^[\w-]+\.[\w-]+\.[\w-]+$/;

/** Lower case, because Swift's `uuidString` is upper case and Apple returns `appAccountToken` lower case. */
export function asAccountId(raw: unknown): string | null {
  return typeof raw === 'string' && UUID.test(raw) ? raw.toLowerCase() : null;
}

export function str(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export function num(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

export function bool(raw: unknown): boolean | null {
  return typeof raw === 'boolean' ? raw : null;
}

export function isoOrNull(ms: unknown): string | null {
  const n = num(ms);
  return n === null ? null : new Date(n).toISOString();
}

/** One store transaction, read the same way whatever delivered it. */
export interface StoreTxn {
  /** Dedup key: Apple `transactionId`, Play `purchaseToken` (`orderId` is absent for promo codes). */
  key: string;
  store: StoreName;
  productId: string;
  /** StoreKit 2 JWS / Play purchase token. Never logged. */
  proof: string;
  /** The account the purchase was stamped with, if any. */
  stamp: string | null;
  pending: boolean;
  /** Apple renewal (no `onPurchase`); `null` when the row can't tell (pre-iOS 17). */
  renewal: boolean | null;
  environment: string | null;
  transactionDate: number;
  raw: RawRow;
}

export function readTxn(raw: RawRow, os: 'ios' | 'android'): StoreTxn | null {
  const productId = str(raw.productId);
  const pending = raw.purchaseState === 'pending';
  const transactionDate = num(raw.transactionDate) ?? 0;
  if (!productId) return null;

  if (os === 'android') {
    const token = str(raw.purchaseToken) ?? str(raw.purchaseTokenAndroid);
    if (!token) return null;
    return {
      key: token,
      store: 'play_store',
      productId,
      proof: token,
      stamp: asAccountId(raw.obfuscatedAccountIdAndroid),
      pending,
      renewal: false,
      environment: null,
      transactionDate,
      raw,
    };
  }

  // '0' is StoreKit's placeholder on replayed sandbox transactions: nothing to key or finish.
  const key = str(raw.transactionId) ?? str(raw.id);
  // expo-iap 4.x's getPendingTransactionsIOS has no JWS and puts the transaction id in `purchaseToken`;
  // RevenuRat refuses that for good, so such a row is skipped (Transaction.updates replays it with its JWS).
  const proof = [raw.jwsRepresentationIOS, raw.purchaseToken].map(str).find((p) => p !== null && JWS.test(p));
  if (!key || key === '0' || !proof) return null;
  const reason = str(raw.reasonIOS) ?? str(raw.reasonStringRepresentationIOS);
  const original = str(raw.originalTransactionIdentifierIOS);
  return {
    key,
    store: 'app_store',
    productId,
    proof,
    stamp: asAccountId(raw.appAccountToken),
    pending,
    renewal: reason ? /renew/i.test(reason) : original && original !== key ? null : false,
    environment: str(raw.environmentIOS),
    transactionDate,
    raw,
  };
}

/** Newest first, as RevenuRat's restore wants them. */
export function newestFirst<T extends { transactionDate: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.transactionDate - a.transactionDate);
}
