import { describe, expect, test } from 'bun:test';
import { createFinisher } from './finish';
import { purchaseRequestFor, runPurchase } from './purchase';
import type { PurchaseDeps } from './purchase';
import { silentLogger } from './ports';
import type { PurchaseOutcome, RawPurchase } from './types';
import {
  androidPlatform,
  createFakeClock,
  createFakeIapPort,
  iosPlatform,
  storeError,
} from '../testing/fakes';
import type { FakeIapPort, FakeIapScript } from '../testing/fakes';

const PRODUCT = 'arena.pro.monthly';
const DAY = 86_400_000;

const clock = createFakeClock();

interface Harness {
  iap: FakeIapPort;
  deps: PurchaseDeps;
  finishCalls: () => number;
  refreshCalls: () => number;
}

function setup(
  script: FakeIapScript = {},
  overrides: Partial<PurchaseDeps> = {}
): Harness {
  const iap = createFakeIapPort(script);
  const platform = overrides.platform ?? iosPlatform;
  let refreshes = 0;
  const deps: PurchaseDeps = {
    iap,
    platform,
    logger: silentLogger,
    finisher: createFinisher({ iap, platform, logger: silentLogger }),
    productType: 'subs',
    refreshEntitlement: async () => {
      refreshes += 1;
    },
    ...overrides,
  };
  return {
    iap,
    deps,
    // `calls` has no key until the call happens; `?? 0` keeps "never called"
    // distinct from a failed assertion on `undefined`.
    finishCalls: () => iap.calls.finishTransaction ?? 0,
    refreshCalls: () => refreshes,
  };
}

/** Narrow so the settled row itself can be asserted on. */
function asPurchased(
  outcome: PurchaseOutcome
): Extract<PurchaseOutcome, { status: 'purchased' }> {
  if (outcome.status !== 'purchased') {
    throw new Error(`expected status 'purchased', got '${outcome.status}'`);
  }
  return outcome;
}

const settledIos: RawPurchase = {
  id: 'txn-1001',
  productId: PRODUCT,
  transactionId: 'txn-1001',
  transactionDate: clock.now(),
  expirationDateIOS: clock.now() + 30 * DAY,
};

describe('runPurchase — a settled transaction', () => {
  test('returns purchased and acknowledges the transaction exactly once', async () => {
    const h = setup({ purchase: settledIos });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('purchased');
    expect(outcome.productId).toBe(PRODUCT);
    expect(asPurchased(outcome).purchase).toEqual(settledIos);
    expect(h.finishCalls()).toBe(1);
    expect(h.iap.args.finishTransaction?.[0]).toEqual({
      purchase: settledIos,
      isConsumable: false,
    });

    // The store replays the same transaction; acknowledging it twice is the bug.
    const replay = await runPurchase(h.deps, PRODUCT);
    expect(replay.status).toBe('purchased');
    expect(h.finishCalls()).toBe(1);
  });

  test('keeps a purchase with no expirationDateIOS', async () => {
    const noExpiry: RawPurchase = {
      id: 'txn-2002',
      productId: PRODUCT,
      transactionId: 'txn-2002',
      transactionDate: clock.now(),
    };
    const h = setup({ purchase: noExpiry });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('purchased');
    expect(asPurchased(outcome).purchase).toEqual(noExpiry);
    expect(h.finishCalls()).toBe(1);
  });

  test('uses element [0] of an array return', async () => {
    const first: RawPurchase = { ...settledIos, id: 'txn-first' };
    const second: RawPurchase = { ...settledIos, id: 'txn-second' };
    const h = setup({ purchase: [first, second] });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(asPurchased(outcome).purchase.id).toBe('txn-first');
    expect(h.finishCalls()).toBe(1);
    expect(h.iap.args.finishTransaction?.[0]).toEqual({
      purchase: first,
      isConsumable: false,
    });
  });

  test('deferFinish leaves the transaction unacknowledged', async () => {
    const h = setup({ purchase: settledIos }, { deferFinish: true });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('purchased');
    expect(asPurchased(outcome).purchase).toEqual(settledIos);
    expect(h.finishCalls()).toBe(0);
  });

  test('stays purchased when finishTransaction rejects', async () => {
    const h = setup({
      purchase: settledIos,
      finish: storeError('service-error', 'acknowledge failed'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('purchased');
    expect(asPurchased(outcome).purchase).toEqual(settledIos);
    expect(h.finishCalls()).toBe(1);
    // Not recorded as done: the replayed transaction must still be finishable.
    expect(h.deps.finisher.has('txn-1001')).toBe(false);
  });
});

describe('runPurchase — no transaction on the promise', () => {
  test('null resolves to pending and acknowledges nothing', async () => {
    const h = setup({ purchase: null });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('pending');
    expect(outcome.productId).toBe(PRODUCT);
    expect(h.finishCalls()).toBe(0);
  });

  test('an empty array resolves to pending and acknowledges nothing', async () => {
    const h = setup({ purchase: [] });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome.status).toBe('pending');
    expect(outcome.productId).toBe(PRODUCT);
    expect(h.finishCalls()).toBe(0);
  });
});

describe('runPurchase — store rejections', () => {
  test("code 'user-cancelled' is cancelled, not failed and not pending", async () => {
    const h = setup({
      purchase: storeError('user-cancelled', 'The user cancelled.'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({ status: 'cancelled', productId: PRODUCT });
    expect(h.finishCalls()).toBe(0);
    expect(h.refreshCalls()).toBe(0);
  });

  test('a codeless rejection whose message mentions cancelling is cancelled', async () => {
    const h = setup({
      purchase: new Error('Purchase was canceled by the user'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({ status: 'cancelled', productId: PRODUCT });
    expect(h.finishCalls()).toBe(0);
  });

  test("code 'deferred-payment' is pending", async () => {
    const h = setup({
      purchase: storeError('deferred-payment', 'Awaiting approval.'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({
      status: 'pending',
      productId: PRODUCT,
      code: 'deferred-payment',
    });
    expect(h.finishCalls()).toBe(0);
  });

  test("code 'pending' is pending", async () => {
    const h = setup({ purchase: storeError('pending', 'Payment pending.') });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({
      status: 'pending',
      productId: PRODUCT,
      code: 'pending',
    });
    expect(h.finishCalls()).toBe(0);
  });

  test("code 'already-owned' refreshes the entitlement exactly once", async () => {
    const h = setup({
      purchase: storeError('already-owned', 'You already own this item.'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({ status: 'already-owned', productId: PRODUCT });
    expect(h.refreshCalls()).toBe(1);
    expect(h.finishCalls()).toBe(0);
  });

  test('a generic decline fails and carries the store message', async () => {
    const h = setup({
      purchase: storeError('unknown-error', 'Your card was declined.'),
    });

    const outcome = await runPurchase(h.deps, PRODUCT);

    expect(outcome).toEqual({
      status: 'failed',
      productId: PRODUCT,
      code: 'unknown-error',
      message: 'Your card was declined.',
    });
    expect(h.finishCalls()).toBe(0);
    expect(h.refreshCalls()).toBe(0);
  });
});

describe('purchaseRequestFor', () => {
  const platformBlock = (payload: unknown): Record<string, unknown> =>
    (payload as { request: Record<string, unknown> }).request;

  test('ios sets apple only — google must be absent, not undefined', () => {
    const payload = purchaseRequestFor(PRODUCT, iosPlatform, 'subs');
    const request = platformBlock(payload);

    expect('apple' in request).toBe(true);
    expect('google' in request).toBe(false);
    expect(Object.keys(request)).toEqual(['apple']);
    expect((payload as { type: string }).type).toBe('subs');
  });

  test('android sets google only — apple must be absent, not undefined', () => {
    const payload = purchaseRequestFor(PRODUCT, androidPlatform, 'in-app');
    const request = platformBlock(payload);

    expect('google' in request).toBe(true);
    expect('apple' in request).toBe(false);
    expect(Object.keys(request)).toEqual(['google']);
    expect(request.google).toEqual({ skus: [PRODUCT] });
    expect((payload as { type: string }).type).toBe('in-app');
  });

  test('ios never lets StoreKit auto-finish the transaction', () => {
    const request = platformBlock(purchaseRequestFor(PRODUCT, iosPlatform));
    const apple = request.apple as Record<string, unknown>;

    expect(apple.sku).toBe(PRODUCT);
    expect(apple.andDangerouslyFinishTransactionAutomatically).toBe(false);
  });
});

describe('runPurchase — proof', () => {
  test('a settled iOS purchase carries its StoreKit JWS', async () => {
    const jws = 'eyJhbGciOiJFUzI1NiJ9.payload.signature';
    const h = setup({ purchase: { ...settledIos, purchaseToken: jws } });

    const outcome = asPurchased(await runPurchase(h.deps, PRODUCT));

    expect(outcome.proof).toEqual({
      platform: 'ios',
      productId: PRODUCT,
      transactionId: 'txn-1001',
      signedTransaction: jws,
      purchaseToken: null,
    });
  });

  test('a settled Android purchase carries its Play token', async () => {
    const h = setup(
      {
        purchase: {
          productId: PRODUCT,
          purchaseToken: 'play-token-1',
          purchaseState: 'purchased',
        },
      },
      { platform: androidPlatform }
    );

    const outcome = asPurchased(await runPurchase(h.deps, PRODUCT));

    expect(outcome.proof?.platform).toBe('android');
    expect(outcome.proof?.purchaseToken).toBe('play-token-1');
  });

  test('a purchase with no token is still purchased, with a null proof', async () => {
    const h = setup({ purchase: settledIos });

    const outcome = asPurchased(await runPurchase(h.deps, PRODUCT));

    expect(outcome.proof).toBeNull();
  });
});
