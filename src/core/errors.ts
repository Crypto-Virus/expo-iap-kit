import type { KitError } from './types';

export type StoreErrorClass =
  | { kind: 'cancelled' }
  | { kind: 'pending' }
  | { kind: 'already_owned' }
  | { kind: 'failed'; error: KitError; storeCode?: string };

/** "The store couldn't answer": Play drops its BillingClient on its own, StoreKit goes offline. */
const UNAVAILABLE = new Set([
  'activity-unavailable',
  'billing-unavailable',
  'connection-closed',
  'feature-not-supported',
  'iap-not-available',
  'init-connection',
  'interrupted',
  'network-error',
  'not-prepared',
  'remote-error',
  'service-disconnected',
  'service-error',
  'service-timeout',
  'sync-error',
]);

const UNAVAILABLE_PRODUCT = new Set(['item-unavailable', 'sku-not-found', 'sku-offer-mismatch', 'query-product']);

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : '';
}

/**
 * Sort a store rejection into what the app must do with it. Codes are expo-iap's
 * (OpenIAP) and identical in 4.x and 5.x; the message is read only where a
 * platform rejects without a code.
 */
export function classifyStoreError(error: unknown): StoreErrorClass {
  const code = codeOf(error);
  const message = messageOf(error);
  if (code === 'user-cancelled' || code === 'E_USER_CANCELLED') return { kind: 'cancelled' };
  // hxh checked `deferred`, which expo-iap never sends.
  if (code === 'deferred-payment' || code === 'pending') return { kind: 'pending' };
  if (code === 'already-owned' || code === 'duplicate-purchase') return { kind: 'already_owned' };
  if (code && UNAVAILABLE_PRODUCT.has(code)) return { kind: 'failed', error: 'product_unavailable', storeCode: code };
  if (code && UNAVAILABLE.has(code)) return { kind: 'failed', error: 'store_unavailable', storeCode: code };
  if (/not allowed/i.test(message)) return { kind: 'failed', error: 'purchase_not_allowed', storeCode: code };
  if (!code && /cancel/i.test(message)) return { kind: 'cancelled' };
  if (!code && /network|offline|connect|unsupported platform/i.test(message)) {
    return { kind: 'failed', error: 'store_unavailable' };
  }
  return { kind: 'failed', error: 'unknown', storeCode: code };
}

/** True when the connection itself should be rebuilt on the next call. */
export function isUnavailable(error: unknown): boolean {
  const c = classifyStoreError(error);
  return c.kind === 'failed' && c.error === 'store_unavailable';
}
