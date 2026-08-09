import { describe, expect, test } from 'bun:test';
import { canFinish, createFinisher, finishKeyOf } from './finish';
import type { LoggerPort } from './ports';
import type { RawPurchase } from './types';
import {
  androidPlatform,
  createFakeClock,
  createFakeIapPort,
  iosPlatform,
  storeError,
  type FakeIapPort,
} from '../testing/fakes';

const clock = createFakeClock();

interface RecordingLogger extends LoggerPort {
  warnings: { message: string; error?: unknown }[];
  errors: { message: string; error?: unknown }[];
}

function createRecordingLogger(): RecordingLogger {
  const logger: RecordingLogger = {
    warnings: [],
    errors: [],
    warn: (message, error) => {
      logger.warnings.push({ message, error });
    },
    error: (message, error) => {
      logger.errors.push({ message, error });
    },
  };
  return logger;
}

interface FinishCall {
  purchase: RawPurchase;
  isConsumable?: boolean;
}

const finishCalls = (iap: FakeIapPort): FinishCall[] =>
  (iap.args.finishTransaction ?? []) as FinishCall[];

const finishCount = (iap: FakeIapPort): number =>
  iap.calls.finishTransaction ?? 0;

describe('finishKeyOf', () => {
  test('prefers id, then purchaseToken, then transactionId', () => {
    expect(
      finishKeyOf({
        id: 'row-id',
        purchaseToken: 'play-token',
        transactionId: '2000000111',
      })
    ).toBe('row-id');

    expect(
      finishKeyOf({
        purchaseToken: 'play-token',
        transactionId: '2000000111',
      })
    ).toBe('play-token');

    expect(finishKeyOf({ transactionId: '2000000111' })).toBe('2000000111');
  });

  test('skips empty strings on the way down the preference order', () => {
    expect(
      finishKeyOf({ id: '', purchaseToken: 'play-token', transactionId: '' })
    ).toBe('play-token');

    expect(
      finishKeyOf({ id: '', purchaseToken: '', transactionId: '2000000111' })
    ).toBe('2000000111');
  });

  test('null when every identifier is absent, empty, or nullish', () => {
    expect(finishKeyOf({ productId: 'sub.monthly' })).toBeNull();
    expect(
      finishKeyOf({ id: '', purchaseToken: '', transactionId: '' })
    ).toBeNull();
    expect(finishKeyOf({ purchaseToken: null, transactionId: null })).toBeNull();
    expect(finishKeyOf(null)).toBeNull();
    expect(finishKeyOf(undefined)).toBeNull();
  });
});

describe('createFinisher — Android acknowledges with the purchase token', () => {
  test('finishes a purchase that carries a token and no transaction id', async () => {
    // Free trials, license testers and promo redemptions arrive like this. Play
    // auto-refunds anything unacknowledged for three days, so gating the finish
    // on transactionId silently revokes every one of them.
    const iap = createFakeIapPort();
    const logger = createRecordingLogger();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger,
    });
    const trial: RawPurchase = {
      productId: 'sub.monthly',
      purchaseToken: 'play-token-free-trial',
      transactionId: null,
      transactionDate: clock.now(),
    };

    await finisher.finish(trial);

    expect(finishCount(iap)).toBe(1);
    expect(finishCalls(iap)[0]!.purchase).toBe(trial);
    expect(finisher.has('play-token-free-trial')).toBe(true);
  });

  test('refuses a purchase with a transaction id but no token', async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });

    await finisher.finish({
      productId: 'sub.monthly',
      transactionId: 'GPA.3311-0000-1111-22222',
      purchaseToken: null,
      transactionDate: clock.now(),
    });

    expect(finishCount(iap)).toBe(0);
    expect(finisher.has('GPA.3311-0000-1111-22222')).toBe(false);
  });

  test("finishes transactionId '0' when the token is valid — the '0' rule is iOS-only", async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });

    await finisher.finish({
      productId: 'sub.monthly',
      transactionId: '0',
      purchaseToken: 'play-token-zero-txn',
      transactionDate: clock.now(),
    });

    expect(finishCount(iap)).toBe(1);
    expect(finisher.has('play-token-zero-txn')).toBe(true);
  });
});

describe('createFinisher — iOS', () => {
  test("refuses transactionId '0' but finishes a real StoreKit transaction", async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: iosPlatform,
      logger: createRecordingLogger(),
    });

    // Replayed / expired sandbox transaction.
    await finisher.finish({
      productId: 'sub.monthly',
      transactionId: '0',
      transactionDate: clock.now(),
    });

    expect(finishCount(iap)).toBe(0);
    expect(finisher.has('0')).toBe(false);

    await finisher.finish({
      productId: 'sub.monthly',
      transactionId: '2000000844112233',
      transactionDate: clock.now(),
    });

    expect(finishCount(iap)).toBe(1);
    expect(finisher.has('2000000844112233')).toBe(true);
  });
});

describe('createFinisher — unidentifiable purchases', () => {
  test('warns through the injected logger and never calls the store', async () => {
    const iap = createFakeIapPort();
    const logger = createRecordingLogger();
    const finisher = createFinisher({
      iap,
      platform: iosPlatform,
      logger,
    });

    await finisher.finish({ productId: 'sub.monthly' });
    await finisher.finish({ id: '', purchaseToken: '', transactionId: '' });

    expect(finishCount(iap)).toBe(0);
    expect(logger.warnings.length).toBe(2);
    expect(logger.warnings[0]!.message).toMatch(/finish/i);
  });
});

describe('createFinisher — exactly-once', () => {
  test('the same transaction delivered twice finishes once', async () => {
    // expo-iap hands the same transaction to both the requestPurchase promise
    // and the purchaseUpdated listener; they are separate objects.
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });
    const fromPromise: RawPurchase = {
      productId: 'sub.monthly',
      purchaseToken: 'play-token-dup',
      transactionDate: clock.now(),
    };
    const fromListener: RawPurchase = {
      productId: 'sub.monthly',
      purchaseToken: 'play-token-dup',
      purchaseState: 'purchased',
      transactionDate: clock.now(),
    };

    await finisher.finish(fromPromise);
    await finisher.finish(fromListener);

    expect(finishCount(iap)).toBe(1);
  });

  test('a rejected finish stays retryable', async () => {
    let attempts = 0;
    const iap = createFakeIapPort({
      finish: () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(storeError('E_NETWORK', 'network down'))
          : Promise.resolve(undefined);
      },
    });
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });
    const purchase: RawPurchase = {
      productId: 'sub.monthly',
      purchaseToken: 'play-token-retry',
      transactionDate: clock.now(),
    };

    await expect(finisher.finish(purchase)).rejects.toThrow('network down');
    expect(finisher.has('play-token-retry')).toBe(false);

    await finisher.finish(purchase);

    expect(finishCount(iap)).toBe(2);
    expect(finisher.has('play-token-retry')).toBe(true);
  });

  test('reset() lets the same purchase be finished again', async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });
    const purchase: RawPurchase = {
      productId: 'sub.monthly',
      purchaseToken: 'play-token-reset',
      transactionDate: clock.now(),
    };

    await finisher.finish(purchase);
    await finisher.finish(purchase);
    expect(finishCount(iap)).toBe(1);

    finisher.reset();

    expect(finisher.has('play-token-reset')).toBe(false);
    await finisher.finish(purchase);
    expect(finishCount(iap)).toBe(2);
  });

  test('has() reports the key that was recorded, not the other identifiers', async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    });

    expect(finisher.has('row-id')).toBe(false);

    await finisher.finish({
      id: 'row-id',
      productId: 'sub.monthly',
      purchaseToken: 'play-token-has',
      transactionDate: clock.now(),
    });

    expect(finisher.has('row-id')).toBe(true);
    expect(finisher.has('play-token-has')).toBe(false);
    expect(finisher.has('never-seen')).toBe(false);
  });
});

describe('createFinisher — isConsumable', () => {
  const purchase = (): RawPurchase => ({
    productId: 'coins.100',
    purchaseToken: 'play-token-consumable',
    transactionDate: clock.now(),
  });

  test('forwards isConsumable: true to the store call', async () => {
    const iap = createFakeIapPort();
    const finisher = createFinisher({
      iap,
      platform: androidPlatform,
      logger: createRecordingLogger(),
      isConsumable: true,
    });

    await finisher.finish(purchase());

    expect(finishCalls(iap)[0]!.isConsumable).toBe(true);
  });

  test('forwards isConsumable: false, and defaults to false when unset', async () => {
    const explicit = createFakeIapPort();
    await createFinisher({
      iap: explicit,
      platform: androidPlatform,
      logger: createRecordingLogger(),
      isConsumable: false,
    }).finish(purchase());

    expect(finishCalls(explicit)[0]!.isConsumable).toBe(false);

    const omitted = createFakeIapPort();
    await createFinisher({
      iap: omitted,
      platform: androidPlatform,
      logger: createRecordingLogger(),
    }).finish(purchase());

    expect(finishCalls(omitted)[0]!.isConsumable).toBe(false);
  });
});

describe('canFinish', () => {
  test('mirrors the platform rules the finisher enforces', () => {
    expect(
      canFinish({ purchaseToken: 'tok', transactionId: null }, androidPlatform)
    ).toBe(true);
    expect(
      canFinish({ purchaseToken: null, transactionId: 'GPA.1' }, androidPlatform)
    ).toBe(false);
    expect(canFinish({ transactionId: '0' }, iosPlatform)).toBe(false);
    expect(
      canFinish({ purchaseToken: 'tok', transactionId: '0' }, androidPlatform)
    ).toBe(true);
    expect(canFinish({ productId: 'sub.monthly' }, iosPlatform)).toBe(false);
    expect(canFinish(null, androidPlatform)).toBe(false);
  });
});
