import type { ClockPort, PlatformPort } from './ports';
import type {
  Entitlement,
  EntitlementRow,
  EntitlementSource,
  RawPurchase,
  StoreAnswer,
} from './types';

/**
 * Apple keeps a subscription in `currentEntitlements` through a 16-day billing
 * retry, and Google grants a comparable account hold. Revoking at `expiresAt`
 * would cut off users the store still considers subscribed.
 */
export const DEFAULT_GRACE_MS = 16 * 24 * 60 * 60 * 1000;

export const EMPTY_ENTITLEMENT: Entitlement = Object.freeze({
  status: 'unknown',
  productId: null,
  expiresAt: null,
  willRenew: null,
  source: 'none',
  checkedAt: null,
});

export function isEntitled(entitlement: Entitlement): boolean {
  return entitlement.status === 'entitled';
}

function numberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function boolOrNull(raw: unknown): boolean | null {
  return typeof raw === 'boolean' ? raw : null;
}

/**
 * Does this row grant access right now?
 *
 * `isActive` is the store's own verdict and outranks everything — it already
 * accounts for grace periods and billing retry. Only when it is absent do we
 * reason about the row ourselves, and then auto-renewal is deliberately NOT
 * consulted: a subscriber who cancelled keeps access until the period they paid
 * for runs out.
 */
export function isEntitledRow(
  row: EntitlementRow | null | undefined,
  platform: PlatformPort,
  now: number
): boolean {
  if (!row) return false;

  const isActive = boolOrNull((row as { isActive?: unknown }).isActive);
  if (isActive !== null) return isActive;

  if (row.isSuspendedAndroid === true) return false;

  const state = row.purchaseState;
  if (typeof state === 'string' && state.length > 0) {
    // 'pending' is an unpaid Play purchase; 'unknown' is not a grant.
    if (state !== 'purchased') return false;
  }

  const expiresAt = numberOrNull(row.expirationDateIOS);
  if (expiresAt !== null && expiresAt <= now) return false;

  if (platform.os === 'android') {
    // A Play row with no state and no token carries nothing to trust.
    return row.purchaseToken != null || row.transactionId != null;
  }
  return true;
}

/** The entitled record a row grants. One reading of the row, so a store answer
 *  and a transaction in hand can never disagree about what the row says. */
function entitledFrom(
  row: EntitlementRow,
  source: EntitlementSource,
  checkedAt: number
): Entitlement {
  return {
    status: 'entitled',
    productId: typeof row.productId === 'string' ? row.productId : null,
    expiresAt: numberOrNull(row.expirationDateIOS),
    willRenew:
      boolOrNull(row.autoRenewingAndroid) ?? boolOrNull(row.isAutoRenewing),
    source,
    checkedAt,
  };
}

/**
 * Reduce store rows to one entitlement. The winner is the row expiring LAST —
 * picking `rows[0]` reports the superseded plan after an upgrade.
 */
export function pickEntitlement(
  rows: readonly EntitlementRow[] | null | undefined,
  platform: PlatformPort,
  clock: ClockPort,
  source: EntitlementSource
): Entitlement {
  const now = clock.now();
  const entitled = (rows ?? []).filter((row) =>
    isEntitledRow(row, platform, now)
  );

  if (entitled.length === 0) {
    return {
      status: 'not-entitled',
      productId: null,
      expiresAt: null,
      willRenew: null,
      source,
      checkedAt: now,
    };
  }

  let winner = entitled[0];
  let expiresAt = numberOrNull(winner.expirationDateIOS);
  for (const row of entitled.slice(1)) {
    const candidate = numberOrNull(row.expirationDateIOS);
    if (candidate !== null && (expiresAt === null || candidate > expiresAt)) {
      winner = row;
      expiresAt = candidate;
    }
  }

  return entitledFrom(winner, source, now);
}

/**
 * Fold a store answer into the entitlement.
 *
 * A failed answer returns `prev` unchanged — identity-equal, so a caller can use
 * `next === prev` to skip both a notify and a disk write. This is the single
 * rule that keeps an offline subscriber subscribed.
 */
export function applyStoreAnswer(
  prev: Entitlement,
  answer: StoreAnswer<readonly EntitlementRow[]>,
  platform: PlatformPort,
  clock: ClockPort,
  source: EntitlementSource = 'store'
): Entitlement {
  if (!answer.ok) return prev;
  return pickEntitlement(answer.value, platform, clock, source);
}

/**
 * A transaction in hand IS the entitlement. A missing `expirationDateIOS` means
 * "no local expiry check is possible" — never "expired", which is how a valid
 * purchase gets thrown away.
 */
export function applyPurchase(
  purchase: RawPurchase,
  clock: ClockPort
): Entitlement {
  return entitledFrom(purchase, 'purchase', clock.now());
}

/**
 * The only revoke path that does not need the store. Keeps `expiresAt` so the
 * record still shows when access ended, and applies the grace window so a
 * billing retry does not read as a lapse.
 */
export function applyLocalExpiry(
  entitlement: Entitlement,
  now: number,
  graceMs: number = DEFAULT_GRACE_MS
): Entitlement {
  if (entitlement.status !== 'entitled') return entitlement;
  if (entitlement.expiresAt === null) return entitlement;
  if (entitlement.expiresAt + graceMs > now) return entitlement;
  return { ...entitlement, status: 'not-entitled' };
}

const RECORD_VERSION = 2;

export function encodeRecord(entitlement: Entitlement): string {
  return JSON.stringify({ v: RECORD_VERSION, ...entitlement });
}

/**
 * Read an already-parsed record. A v1 record (`{isSubscribed, expiresAt}`,
 * written by the zustand store before this module existed) maps `false` to
 * `unknown`, not `not-entitled` — a stale negative must never outrank the
 * store. The zustand `migrate` hook reads the same shape, so it decodes here
 * rather than restating the rule.
 */
export function entitlementFromRecord(parsed: unknown): Entitlement | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;

  if (typeof row.status === 'string') {
    if (
      row.status !== 'entitled' &&
      row.status !== 'not-entitled' &&
      row.status !== 'unknown'
    ) {
      return null;
    }
    return {
      status: row.status,
      productId: typeof row.productId === 'string' ? row.productId : null,
      expiresAt: numberOrNull(row.expiresAt),
      willRenew: boolOrNull(row.willRenew),
      source: 'cache',
      checkedAt: numberOrNull(row.checkedAt),
    };
  }

  if (typeof row.isSubscribed === 'boolean') {
    return {
      status: row.isSubscribed ? 'entitled' : 'unknown',
      productId: typeof row.productId === 'string' ? row.productId : null,
      expiresAt: numberOrNull(row.expiresAt),
      willRenew: null,
      source: 'cache',
      checkedAt: numberOrNull(row.checkedAt),
    };
  }

  return null;
}

/** Decode a persisted record. Malformed JSON reads as "nothing stored". */
export function decodeRecord(raw: string | null): Entitlement | null {
  if (!raw) return null;
  try {
    return entitlementFromRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}
