import type { RestoreOutcome } from '../core/types';
import type { UseIAPSetupConfig } from './useIAPSetup';

export type RestoreHandlers = Pick<
  UseIAPSetupConfig,
  | 'onRestoreSuccess'
  | 'onRestoreError'
  | 'onNoSubscriptionFound'
  | 'onSubscriptionExpired'
>;

/**
 * Route a restore outcome to the legacy callbacks. Free of React and the
 * zustand store, so the mapping tests without rendering the hook.
 */
export function reportRestore(
  outcome: RestoreOutcome,
  handlers: RestoreHandlers,
  wasSubscribed: boolean
): void {
  if (outcome.status === 'restored') {
    handlers.onRestoreSuccess?.(outcome.purchases, outcome.proofs);
    return;
  }
  if (outcome.status === 'store-unavailable') {
    handlers.onRestoreError?.({ code: outcome.code, message: outcome.message });
    return;
  }
  // The store answered and there is nothing to restore. Only a user who was
  // subscribed a moment ago has actually lapsed.
  if (wasSubscribed) handlers.onSubscriptionExpired?.();
  else handlers.onNoSubscriptionFound?.();
}
