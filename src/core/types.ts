/**
 * Headless types. Nothing here imports react, react-native, zustand, storage,
 * or expo-iap at runtime — the core is portable and unit-testable on its own.
 */

export type EntitlementStatus = 'unknown' | 'entitled' | 'not-entitled';

/** Where the current status came from. `unknown` + `none` is the pre-answer state. */
export type EntitlementSource = 'none' | 'cache' | 'store' | 'purchase';

export interface Entitlement {
  status: EntitlementStatus;
  productId: string | null;
  /** ms epoch, or null when the platform does not report one (Android). */
  expiresAt: number | null;
  /** Auto-renew preference. NEVER gates access — a cancelled subscription is
   *  still paid for until it expires. */
  willRenew: boolean | null;
  source: EntitlementSource;
  checkedAt: number | null;
}

/**
 * Every store call resolves to this instead of throwing, so "the store said no"
 * stays distinguishable from "the store could not answer". Collapsing the two
 * is what downgrades offline subscribers to Free.
 */
export type StoreAnswer<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: 'unavailable' | 'unsupported';
      code?: string;
      message?: string;
    };

/**
 * What a server needs to tie a store purchase to an account: the StoreKit-signed
 * JWS on iOS, the Play purchase token on Android. A bare transaction id proves
 * nothing — it is guessable, and anyone can send it.
 */
export interface PurchaseProof {
  platform: 'ios' | 'android';
  productId: string | null;
  transactionId: string | null;
  /** iOS StoreKit JWS. */
  signedTransaction: string | null;
  /** Android Play purchase token. */
  purchaseToken: string | null;
}

export type PurchaseOutcome =
  | {
      status: 'purchased';
      productId: string;
      purchase: RawPurchase;
      /** Null when the transaction carries no token to prove it with. */
      proof: PurchaseProof | null;
    }
  /** User dismissed the sheet. Not an error; never alert. */
  | { status: 'cancelled'; productId: string }
  /** Ask to Buy awaiting a parent, a deferred Play payment, or a transaction the
   *  store routes to the purchase listener instead of the promise. Not a sale. */
  | { status: 'pending'; productId: string; code?: string }
  /** Already subscribed — entitlement is refreshed before this is returned. */
  | { status: 'already-owned'; productId: string }
  | { status: 'failed'; productId: string; code?: string; message: string };

export type RestoreOutcome =
  | {
      status: 'restored';
      entitlement: Entitlement;
      purchases: EntitlementRow[];
      /** One per distinct token among `purchases`, for moving them to an account. */
      proofs: PurchaseProof[];
    }
  /** The store answered and there is nothing to restore. */
  | { status: 'nothing-to-restore' }
  /** The store could not answer. Must never reach a paying user as "no purchase". */
  | { status: 'store-unavailable'; code?: string; message?: string };

export interface ProductsResult {
  /** Raw store rows, unnormalised. Empty when the store could not answer. */
  products: RawProduct[];
  fallbackProducts: RawProduct[];
  source: 'store' | 'fallback' | 'none';
  error?: { code?: string; message?: string };
}

/*
 * Structural views over expo-iap rows. Read loosely rather than through
 * expo-iap's own generics: those change shape across 3.x/4.x, these fields do
 * not. A rename then breaks here, in one file, instead of in every consumer.
 */

export interface RawProduct {
  id?: string;
  productId?: string;
  [key: string]: unknown;
}

export interface RawPurchase {
  id?: string;
  productId?: string;
  transactionId?: string | null;
  purchaseToken?: string | null;
  expirationDateIOS?: number | null;
  autoRenewingAndroid?: boolean | null;
  isAutoRenewing?: boolean | null;
  purchaseState?: string | null;
  isSuspendedAndroid?: boolean | null;
  transactionDate?: number | null;
  [key: string]: unknown;
}

export interface RawActiveSubscription {
  productId?: string;
  /** Present on `getActiveSubscriptions` rows in expo-iap 3.4.9 and 4.7.2. */
  isActive?: boolean | null;
  expirationDateIOS?: number | null;
  autoRenewingAndroid?: boolean | null;
  isAutoRenewing?: boolean | null;
  purchaseState?: string | null;
  isSuspendedAndroid?: boolean | null;
  purchaseToken?: string | null;
  transactionId?: string | null;
  [key: string]: unknown;
}

/** Anything entitlement can be derived from. */
export type EntitlementRow = RawPurchase | RawActiveSubscription;
