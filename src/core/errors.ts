import type { StoreAnswer } from './types';

/** expo-iap's `ErrorCode.UserCancelled` value, stable across 3.x and 4.x. */
export const USER_CANCELLED = 'user-cancelled';

export type StoreErrorClass =
  | 'cancelled'
  | 'pending'
  | 'already-owned'
  | 'not-owned'
  | 'unavailable'
  | 'failed';

export interface StoreErrorInfo {
  class: StoreErrorClass;
  code?: string;
  message?: string;
}

/**
 * Codes that mean "the store could not answer right now". Treating any of these
 * as an authoritative negative is what revokes access from a subscriber who is
 * merely offline or on a flaky Play connection.
 */
const UNAVAILABLE_CODES = new Set([
  'billing-unavailable',
  'connection-closed',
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
  'activity-unavailable',
  'feature-not-supported',
]);

const PENDING_CODES = new Set(['deferred-payment', 'pending']);

/** True when the store rejected because it could not be reached, not because
 *  the request was wrong. Such a rejection invalidates the connection itself. */
export function isUnavailableCode(code: string | undefined): boolean {
  return code !== undefined && UNAVAILABLE_CODES.has(code);
}

export function extractCode(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

export function extractMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' && message.length > 0 ? message : undefined;
}

/**
 * Sort a store rejection into the one bucket that decides what the user sees.
 * Code first; the message is only consulted for cancellation and for platforms
 * that reject with a bare string (expo-iap 4 throws `Unsupported platform: web`).
 */
export function classifyStoreError(error: unknown): StoreErrorInfo {
  const code = extractCode(error);
  const message = extractMessage(error);
  const info = { code, message };

  // `E_USER_CANCELLED` is the pre-OpenIAP spelling; still emitted by older
  // native layers and by react-native-iap-compatible mocks.
  if (code === USER_CANCELLED || code === 'E_USER_CANCELLED') {
    return { class: 'cancelled', ...info };
  }
  if (code && PENDING_CODES.has(code)) return { class: 'pending', ...info };
  if (code === 'already-owned' || code === 'duplicate-purchase') {
    return { class: 'already-owned', ...info };
  }
  if (code === 'item-not-owned') return { class: 'not-owned', ...info };
  if (code && UNAVAILABLE_CODES.has(code)) {
    return { class: 'unavailable', ...info };
  }

  if (message && /cancel/i.test(message)) return { class: 'cancelled', ...info };
  if (message && /unsupported platform/i.test(message)) {
    return { class: 'unavailable', ...info };
  }
  if (!code && message && /network|offline|connect/i.test(message)) {
    return { class: 'unavailable', ...info };
  }

  return { class: 'failed', ...info };
}

/**
 * Run a store call and never throw. Everything downstream branches on
 * `answer.ok`, so an unreachable store can only ever leave state alone.
 */
export async function attempt<T>(
  call: () => Promise<T>
): Promise<StoreAnswer<T>> {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    const info = classifyStoreError(error);
    return {
      ok: false,
      reason: info.class === 'unavailable' ? 'unavailable' : 'unsupported',
      code: info.code,
      message: info.message,
    };
  }
}
