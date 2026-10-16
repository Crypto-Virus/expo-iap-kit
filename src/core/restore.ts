import { isEntitledRow, pickEntitlement } from './entitlement';
import { attempt } from './errors';
import { purchaseProofs } from './proof';
import type { ClockPort, IapPort, LoggerPort, PlatformPort } from './ports';
import type { EntitlementRow, RestoreOutcome } from './types';

export interface RestoreDeps {
  iap: IapPort;
  platform: PlatformPort;
  clock: ClockPort;
  logger: LoggerPort;
  productIds: string[];
}

function matchesConfigured(row: EntitlementRow, productIds: string[]): boolean {
  if (productIds.length === 0) return true;
  const id = typeof row.productId === 'string' ? row.productId : null;
  return id !== null && productIds.includes(id);
}

/**
 * Restore, decided ONCE from every answer.
 *
 * The mistake this replaces was latching on whichever query resolved first, so
 * an empty `availablePurchases` reported "nothing to restore" while the
 * authoritative `activeSubscriptions` was still in flight — an active
 * subscriber told they had never bought anything.
 *
 * `restorePurchases()` (iOS `syncIOS`) resolves void and is best-effort: its
 * rejection alone is not a failed restore, because the two queries below are
 * what actually answer the question.
 */
export async function runRestore(deps: RestoreDeps): Promise<RestoreOutcome> {
  if (deps.iap.restorePurchases) {
    const synced = await attempt(() => deps.iap.restorePurchases!());
    if (!synced.ok) {
      deps.logger.warn(`[iap] restore sync failed: ${synced.message ?? synced.code ?? ''}`);
    }
  }

  const [active, available] = await Promise.all([
    attempt(() => deps.iap.getActiveSubscriptions(deps.productIds)),
    attempt(() =>
      deps.iap.getAvailablePurchases({ onlyIncludeActiveItemsIOS: true })
    ),
  ]);

  const now = deps.clock.now();
  const rows: EntitlementRow[] = [
    ...(active.ok ? active.value : []),
    ...(available.ok ? available.value : []),
  ].filter(
    (row) =>
      matchesConfigured(row, deps.productIds) &&
      isEntitledRow(row, deps.platform, now)
  );

  /*
   * One query is enough to prove a purchase, but BOTH have to answer to prove
   * the absence of one. A rejected `getActiveSubscriptions` beside an empty
   * `getAvailablePurchases` looks identical to "never bought anything", and
   * reporting that revokes access from a subscriber whose store was merely down.
   */
  if (rows.length === 0) {
    const failure = !active.ok ? active : !available.ok ? available : null;
    if (failure) {
      return {
        status: 'store-unavailable',
        code: failure.code,
        message: failure.message,
      };
    }
    return { status: 'nothing-to-restore' };
  }

  return {
    status: 'restored',
    entitlement: pickEntitlement(rows, deps.platform, deps.clock, 'store'),
    purchases: rows,
    proofs: purchaseProofs(rows, deps.platform),
  };
}
