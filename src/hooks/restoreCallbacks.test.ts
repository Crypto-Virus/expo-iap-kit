import { describe, expect, test } from 'bun:test';
import { createIapCore } from '../core/createIapCore';
import type { PurchaseProof, RestoreOutcome } from '../core/types';
import { reportRestore } from './restoreCallbacks';
import { createFakeClock, createFakeIapPort, iosPlatform } from '../testing/fakes';

const DAY = 24 * 60 * 60 * 1000;
const PRODUCT = 'pro.monthly';
const JWS = 'eyJhbGciOiJFUzI1NiJ9.payload.signature';

describe('reportRestore', () => {
  test('hands onRestoreSuccess the store rows and their proofs', async () => {
    const clock = createFakeClock();
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: PRODUCT,
          isActive: true,
          transactionId: 'tx-1',
          expirationDateIOS: clock.now() + 30 * DAY,
          purchaseToken: JWS,
        },
      ],
    });
    const core = createIapCore({
      iap,
      platform: iosPlatform,
      productIds: [PRODUCT],
      clock,
    });

    const calls: { purchases: unknown[]; proofs?: PurchaseProof[] }[] = [];
    reportRestore(
      await core.restore(),
      { onRestoreSuccess: (purchases, proofs) => calls.push({ purchases, proofs }) },
      false
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].purchases).toHaveLength(1);
    expect(calls[0].proofs).toEqual([
      {
        platform: 'ios',
        productId: PRODUCT,
        transactionId: 'tx-1',
        signedTransaction: JWS,
        purchaseToken: null,
      },
    ]);
  });

  test('a one-argument onRestoreSuccess still receives the rows', () => {
    const row = { productId: PRODUCT, purchaseToken: JWS };
    const outcome: RestoreOutcome = {
      status: 'restored',
      entitlement: {
        status: 'entitled',
        productId: PRODUCT,
        expiresAt: null,
        willRenew: null,
        source: 'store',
        checkedAt: null,
      },
      purchases: [row],
      proofs: [],
    };

    const received: unknown[][] = [];
    reportRestore(
      outcome,
      { onRestoreSuccess: (purchases) => received.push(purchases) },
      false
    );

    expect(received).toEqual([[row]]);
  });

  test('store-unavailable reaches onRestoreError, never onNoSubscriptionFound', () => {
    const seen: string[] = [];
    reportRestore(
      { status: 'store-unavailable', code: 'network-error', message: 'offline' },
      {
        onRestoreError: (error) => seen.push(`error:${error?.code}`),
        onNoSubscriptionFound: () => seen.push('none'),
      },
      false
    );

    expect(seen).toEqual(['error:network-error']);
  });

  test('nothing-to-restore is an expiry only for a user who was subscribed', () => {
    const seen: string[] = [];
    const handlers = {
      onNoSubscriptionFound: () => seen.push('none'),
      onSubscriptionExpired: () => seen.push('expired'),
    };

    reportRestore({ status: 'nothing-to-restore' }, handlers, true);
    reportRestore({ status: 'nothing-to-restore' }, handlers, false);

    expect(seen).toEqual(['expired', 'none']);
  });
});
