/**
 * Public types of the kit (docs/kit-contract.md in the RevenuRat repo). Nothing
 * here imports React, React Native or expo-iap.
 */

export type ProductType =
  | 'auto_renewable'
  | 'non_renewing'
  | 'consumable'
  | 'non_consumable';

export type StoreName = 'app_store' | 'play_store';

export interface ProductConfig {
  id: string;
  type: ProductType;
  /** Device-only mode and local grants (store fallback, queued purchases); RevenuRat owns the mapping otherwise. */
  entitlements?: string[];
  fallbackPrice?: { displayPrice: string; price: number; currency: string };
}

export type AnalyticsProps = Record<string, string | number | boolean | null>;
export type AnalyticsSink = (name: string, props: AnalyticsProps) => void;

export interface PurchasesConfig {
  /** RevenuRat public key (`pk_…`). Required unless `verification: 'none'`. */
  apiKey?: string;
  /** RevenuRat base URL. Required unless `verification: 'none'`. */
  baseUrl?: string;
  verification?: 'revenurat' | 'none';
  products: ProductConfig[];
  storage?: StoragePort;
  analytics?: AnalyticsSink;
  enabled?: boolean;
}

export interface StoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface IntroOffer {
  kind: 'trial' | 'discount';
  /** ISO 8601 duration of the whole offer (`P3D`, `P1M`). */
  period: string;
  displayPrice?: string;
}

export interface Product {
  id: string;
  type: ProductType;
  title: string;
  displayPrice: string;
  price: number;
  currency: string;
  /** ISO 8601 billing period, subscriptions only. */
  period?: string;
  introOffer?: IntroOffer;
  /** `null` = couldn't tell; never read it as `false`. */
  introEligible: boolean | null;
  fromStore: boolean;
}

export interface ProductsResult {
  products: Product[];
  source: 'store' | 'fallback' | 'none';
  error?: string;
}

export interface Entitlement {
  active: boolean;
  /** ISO time, or null (lifetime, or Play without a server answer). */
  expiresAt: string | null;
  productId: string;
  store: StoreName | 'manual';
  environment: 'Production' | 'Sandbox' | null;
  /** Never gates access: a cancelled subscription is paid until it expires. */
  willRenew: boolean | null;
  grace: boolean;
}

export interface State {
  accountId: string | null;
  status: 'unknown' | 'active' | 'inactive';
  entitlements: Record<string, Entitlement>;
  source: 'none' | 'cache' | 'revenurat' | 'store';
  checkedAt: number | null;
  /** Products another account owns; the app offers "Use it here" (explicit restore). */
  ownedElsewhere: string[];
  /** Every active entitlement is Sandbox. Reported, never acted on. */
  sandbox: boolean;
}

/** RevenuRat's one-time purchase record (`purchase` in the receipt answer). */
export type OneTimePurchase = Record<string, unknown> & { id?: string; product_id?: string };

export type KitError =
  | 'no_account'
  | 'busy'
  | 'product_unavailable'
  | 'purchase_not_allowed'
  | 'store_unavailable'
  | 'server_unavailable'
  | 'server_refused'
  | 'unknown';

export type PurchaseResult =
  | {
      status: 'purchased';
      productId: string;
      entitlements: Record<string, Entitlement>;
      purchase?: OneTimePurchase;
      environment: string | null;
    }
  /** The store charged; RevenuRat hasn't answered yet. Say "purchase received, confirming", never "failed". */
  | { status: 'queued'; productId: string }
  | { status: 'pending'; productId: string }
  | { status: 'cancelled'; productId: string }
  | { status: 'owned_elsewhere'; productId: string }
  | { status: 'failed'; productId: string; error: KitError; code?: string; storeCode?: string };

export type RestoreOutcome =
  | 'claimed'
  | 'refreshed'
  | 'transferred'
  | 'owned_elsewhere'
  | 'cooldown'
  | 'refused'
  | 'invalid';

export interface RestoreItem {
  productId: string;
  outcome: RestoreOutcome;
  cooldownUntil?: string;
}

export type RestoreResult =
  | { status: 'ok'; items: RestoreItem[]; entitlements: Record<string, Entitlement> }
  | { status: 'failed'; error: KitError; code?: string };

export interface PurchaseEvent {
  /** The account RevenuRat recorded it for (may differ from the current one); null in device-only mode without an account. */
  accountId: string | null;
  productId: string;
  productType: ProductType;
  store: StoreName;
  environment: string | null;
  purchase?: OneTimePurchase;
  via: 'purchase' | 'listener' | 'queue';
}

export interface Purchases {
  /** Throws `invalid_account` for a non-UUID. */
  setAccount(accountId: string | null): Promise<void>;
  getProducts(): Promise<ProductsResult>;
  purchase(productId: string, opts?: { offerId?: string }): Promise<PurchaseResult>;
  restore(opts: { mode: 'auto' | 'explicit' }): Promise<RestoreResult>;
  getState(): State;
  onChange(fn: (state: State) => void): () => void;
  onPurchase(fn: (event: PurchaseEvent) => void): () => void;
  manageSubscriptions(): Promise<boolean>;
}
