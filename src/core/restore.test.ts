import { describe, expect, test } from 'bun:test';
import { runRestore, type RestoreDeps } from './restore';
import type { PlatformPort } from './ports';
import type {
  RawActiveSubscription,
  RawPurchase,
  RestoreOutcome,
} from './types';
import {
  androidPlatform,
  createFakeClock,
  createFakeIapPort,
  createRecordingLogger,
  iosPlatform,
  storeError,
  type FakeIapPort,
  type RecordingLogger,
} from '../testing/fakes';

const DAY = 24 * 60 * 60 * 1000;
const PRODUCT_IDS = ['pro.monthly', 'pro.yearly'];

function makeDeps(options: {
  iap: FakeIapPort;
  platform?: PlatformPort;
  productIds?: string[];
  logger?: RecordingLogger;
  now?: number;
}): RestoreDeps & { logger: RecordingLogger } {
  return {
    iap: options.iap,
    platform: options.platform ?? iosPlatform,
    clock: createFakeClock(options.now),
    logger: options.logger ?? createRecordingLogger(),
    productIds: options.productIds ?? PRODUCT_IDS,
  };
}

/** Narrow to the restored branch, failing loudly with the status we did get. */
function restored(
  outcome: RestoreOutcome
): Extract<RestoreOutcome, { status: 'restored' }> {
  if (outcome.status !== 'restored') {
    throw new Error(`expected 'restored', got '${outcome.status}'`);
  }
  return outcome;
}

describe('runRestore — every answer decides, not the fastest one', () => {
  test('a slow entitled activeSubscriptions beats a fast empty availablePurchases', async () => {
    const settled: string[] = [];
    const active: RawActiveSubscription = {
      productId: 'pro.monthly',
      isActive: true,
      expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
    };
    const iap = createFakeIapPort({
      availablePurchases: () =>
        Promise.resolve([] as RawPurchase[]).then((rows) => {
          settled.push('available');
          return rows;
        }),
      activeSubscriptions: () =>
        new Promise<RawActiveSubscription[]>((resolve) =>
          setTimeout(() => {
            settled.push('active');
            resolve([active]);
          }, 20)
        ),
    });

    const outcome = await runRestore(makeDeps({ iap }));

    // Without this the case proves nothing: the empty answer must arrive first.
    expect(settled).toEqual(['available', 'active']);
    expect(restored(outcome).entitlement.productId).toBe('pro.monthly');
    expect(outcome.status).toBe('restored');
  });

  test('a slow entitled availablePurchases beats a fast empty activeSubscriptions', async () => {
    const settled: string[] = [];
    const purchase: RawPurchase = {
      productId: 'pro.yearly',
      transactionId: 'tx-9',
      expirationDateIOS: 1_700_000_000_000 + 300 * DAY,
    };
    const iap = createFakeIapPort({
      activeSubscriptions: () =>
        Promise.resolve([] as RawActiveSubscription[]).then((rows) => {
          settled.push('active');
          return rows;
        }),
      availablePurchases: () =>
        new Promise<RawPurchase[]>((resolve) =>
          setTimeout(() => {
            settled.push('available');
            resolve([purchase]);
          }, 20)
        ),
    });

    const outcome = await runRestore(makeDeps({ iap }));

    expect(settled).toEqual(['active', 'available']);
    expect(restored(outcome).entitlement.productId).toBe('pro.yearly');
  });

  test('both queries rejecting is store-unavailable, never nothing-to-restore', async () => {
    const iap = createFakeIapPort({
      activeSubscriptions: storeError('network-error', 'offline'),
      availablePurchases: storeError('service-error', 'play died'),
    });

    const outcome = await runRestore(makeDeps({ iap }));

    expect(outcome.status).toBe('store-unavailable');
    expect(outcome).toEqual({
      status: 'store-unavailable',
      code: 'network-error',
      message: 'offline',
    });
  });

  /*
   * One query proves a purchase; it takes BOTH to prove the absence of one.
   * An empty list beside a rejection is indistinguishable from "never bought
   * anything", and reporting that revokes access from a paying subscriber.
   */
  test('one empty answer plus one rejection is store-unavailable', async () => {
    const activeFailed = await runRestore(
      makeDeps({
        iap: createFakeIapPort({
          activeSubscriptions: storeError('network-error', 'offline'),
          availablePurchases: [],
        }),
      })
    );
    const availableFailed = await runRestore(
      makeDeps({
        iap: createFakeIapPort({
          activeSubscriptions: [],
          availablePurchases: storeError('service-error', 'play died'),
        }),
      })
    );

    expect(activeFailed).toEqual({
      status: 'store-unavailable',
      code: 'network-error',
      message: 'offline',
    });
    expect(availableFailed).toEqual({
      status: 'store-unavailable',
      code: 'service-error',
      message: 'play died',
    });
  });

  test('one rejection cannot hide the other query`s active subscription', async () => {
    const iap = createFakeIapPort({
      availablePurchases: storeError('service-error', 'play died'),
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
        },
      ],
    });

    const outcome = await runRestore(makeDeps({ iap }));

    expect(restored(outcome).entitlement.productId).toBe('pro.monthly');
  });

  test('both queries answering empty is nothing-to-restore', async () => {
    const iap = createFakeIapPort({ activeSubscriptions: [], availablePurchases: [] });

    const outcome = await runRestore(makeDeps({ iap }));

    expect(outcome).toEqual({ status: 'nothing-to-restore' });
  });

  test('an entitled row for an unconfigured product is nothing-to-restore', async () => {
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'some.other.app.sub',
          isActive: true,
          expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
        },
      ],
    });

    const outcome = await runRestore(
      makeDeps({ iap, productIds: ['pro.monthly'] })
    );

    expect(outcome).toEqual({ status: 'nothing-to-restore' });
  });

  test('a cancelled but unexpired Android subscription still restores', async () => {
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          autoRenewingAndroid: false,
          purchaseToken: 'token-1',
        },
      ],
    });

    const outcome = await runRestore(
      makeDeps({ iap, platform: androidPlatform })
    );

    const { entitlement } = restored(outcome);
    expect(entitlement.status).toBe('entitled');
    expect(entitlement.productId).toBe('pro.monthly');
    // Auto-renew is reported, never used to withhold access.
    expect(entitlement.willRenew).toBe(false);
  });

  test('restored carries an entitled entitlement and the matching store rows', async () => {
    const now = 1_700_000_000_000;
    const row: RawActiveSubscription = {
      productId: 'pro.yearly',
      isActive: true,
      expirationDateIOS: now + 200 * DAY,
      isAutoRenewing: true,
    };
    const iap = createFakeIapPort({ activeSubscriptions: [row] });

    const outcome = await runRestore(makeDeps({ iap, now }));
    const result = restored(outcome);

    expect(result.entitlement).toEqual({
      status: 'entitled',
      productId: 'pro.yearly',
      expiresAt: now + 200 * DAY,
      willRenew: true,
      source: 'store',
      checkedAt: now,
    });
    expect(result.purchases).toHaveLength(1);
    // The caller receives the store row itself, not a summary of it.
    expect(result.purchases[0]).toBe(row);
  });

  test('a rejecting restorePurchases does not fail a restore the queries can answer', async () => {
    const logger = createRecordingLogger();
    const iap = createFakeIapPort({
      restore: storeError('sync-error', 'syncIOS blew up'),
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
        },
      ],
    });

    const outcome = await runRestore(makeDeps({ iap, logger }));

    expect(iap.calls.restorePurchases).toBe(1);
    expect(restored(outcome).entitlement.status).toBe('entitled');
    expect(logger.warnings).toHaveLength(1);
    expect(logger.errors).toHaveLength(0);
  });

  test('a port without restorePurchases at all still restores', async () => {
    const iap = createFakeIapPort({
      omit: ['restorePurchases'],
      availablePurchases: [
        {
          productId: 'pro.monthly',
          transactionId: 'tx-1',
          expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
        },
      ],
    });

    expect(iap.restorePurchases).toBeUndefined();

    const outcome = await runRestore(makeDeps({ iap }));

    expect(restored(outcome).entitlement.productId).toBe('pro.monthly');
    expect(iap.calls.restorePurchases).toBeUndefined();
  });

  test('rows from both queries are pooled before the entitlement is picked', async () => {
    const now = 1_700_000_000_000;
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          expirationDateIOS: now + 10 * DAY,
        },
      ],
      availablePurchases: [
        {
          productId: 'pro.yearly',
          transactionId: 'tx-2',
          expirationDateIOS: now + 300 * DAY,
        },
      ],
    });

    const outcome = await runRestore(makeDeps({ iap, now }));
    const result = restored(outcome);

    expect(result.purchases).toHaveLength(2);
    expect(result.purchases.map((row) => row.productId)).toEqual([
      'pro.monthly',
      'pro.yearly',
    ]);
    // The later-expiring row wins, and it came from the second query.
    expect(result.entitlement.productId).toBe('pro.yearly');
    expect(result.entitlement.expiresAt).toBe(now + 300 * DAY);
  });
});

describe('runRestore — proofs for moving a subscription between accounts', () => {
  const JWS = 'eyJhbGciOiJFUzI1NiJ9.payload.signature';

  test('carries one proof per transaction, though both queries report it', async () => {
    const now = 1_700_000_000_000;
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          transactionId: 'tx-1',
          expirationDateIOS: now + 30 * DAY,
          purchaseToken: JWS,
        },
      ],
      availablePurchases: [
        {
          id: 'tx-1',
          productId: 'pro.monthly',
          transactionId: 'tx-1',
          expirationDateIOS: now + 30 * DAY,
          purchaseToken: JWS,
        },
      ],
    });

    const result = restored(await runRestore(makeDeps({ iap, now })));

    expect(result.purchases).toHaveLength(2);
    expect(result.proofs).toEqual([
      {
        platform: 'ios',
        productId: 'pro.monthly',
        transactionId: 'tx-1',
        signedTransaction: JWS,
        purchaseToken: null,
      },
    ]);
  });

  test('carries the Play token on Android', async () => {
    const iap = createFakeIapPort({
      activeSubscriptions: [
        { productId: 'pro.monthly', isActive: true, purchaseToken: 'token-1' },
      ],
    });

    const result = restored(
      await runRestore(makeDeps({ iap, platform: androidPlatform }))
    );

    expect(result.proofs).toHaveLength(1);
    expect(result.proofs[0].purchaseToken).toBe('token-1');
    expect(result.proofs[0].signedTransaction).toBeNull();
  });

  test('a row with no token still restores, with no proof for it', async () => {
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          expirationDateIOS: 1_700_000_000_000 + 30 * DAY,
        },
      ],
    });

    const result = restored(await runRestore(makeDeps({ iap })));

    expect(result.entitlement.status).toBe('entitled');
    expect(result.proofs).toEqual([]);
  });

  test('no proof for a row that grants nothing', async () => {
    const now = 1_700_000_000_000;
    const iap = createFakeIapPort({
      activeSubscriptions: [
        {
          productId: 'pro.monthly',
          isActive: true,
          expirationDateIOS: now + 30 * DAY,
          purchaseToken: JWS,
        },
      ],
      availablePurchases: [
        {
          productId: 'pro.yearly',
          transactionId: 'tx-lapsed',
          expirationDateIOS: now - 30 * DAY,
          purchaseToken: 'lapsed-jws',
        },
      ],
    });

    const result = restored(await runRestore(makeDeps({ iap, now })));

    expect(result.proofs.map((p) => p.signedTransaction)).toEqual([JWS]);
  });
});
