import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_GRACE_MS,
  applyLocalExpiry,
  applyPurchase,
  applyStoreAnswer,
  decodeRecord,
  encodeRecord,
  isEntitledRow,
  pickEntitlement,
} from './entitlement';
import type { Entitlement, EntitlementRow, StoreAnswer } from './types';
import {
  androidPlatform,
  createFakeClock,
  iosPlatform,
} from '../testing/fakes';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const entitledAt = (
  now: number,
  overrides: Partial<Entitlement> = {}
): Entitlement => ({
  status: 'entitled',
  productId: 'pro.yearly',
  expiresAt: now + 30 * DAY,
  willRenew: true,
  source: 'store',
  checkedAt: now,
  ...overrides,
});

describe('applyStoreAnswer — an unanswerable store never downgrades', () => {
  test('{ok:false} returns the previous object identity', () => {
    const clock = createFakeClock();
    const prev = entitledAt(clock.now());
    const answer: StoreAnswer<readonly EntitlementRow[]> = {
      ok: false,
      reason: 'unavailable',
      code: 'iap-not-available',
    };

    const next = applyStoreAnswer(prev, answer, iosPlatform, clock);

    expect(next).toBe(prev);
    expect(next.status).toBe('entitled');
    expect(next.source).toBe('store');
    expect(next.checkedAt).toBe(prev.checkedAt);
  });

  test('{ok:true, value:[]} is an authoritative negative and does downgrade', () => {
    const clock = createFakeClock();
    const prev = entitledAt(clock.now() - 5 * DAY);

    const next = applyStoreAnswer(
      prev,
      { ok: true, value: [] },
      iosPlatform,
      clock
    );

    expect(next).not.toBe(prev);
    expect(next.status).toBe('not-entitled');
    expect(next.productId).toBeNull();
    expect(next.expiresAt).toBeNull();
    expect(next.source).toBe('store');
    expect(next.checkedAt).toBe(clock.now());
  });
});

describe('isEntitledRow — isActive is the store verdict', () => {
  test('isActive:true entitles even with auto-renew switched off', () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.yearly',
      isActive: true,
      autoRenewingAndroid: false,
      isAutoRenewing: false,
      expirationDateIOS: clock.now() + 10 * DAY,
    };

    expect(isEntitledRow(row, iosPlatform, clock.now())).toBe(true);
    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(true);
  });

  test('isActive:false is not entitled whatever the other fields say', () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.yearly',
      isActive: false,
      autoRenewingAndroid: true,
      isAutoRenewing: true,
      purchaseState: 'purchased',
      purchaseToken: 'token-1',
      transactionId: 'txn-1',
      expirationDateIOS: clock.now() + 365 * DAY,
    };

    expect(isEntitledRow(row, iosPlatform, clock.now())).toBe(false);
    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(false);
  });

  test('null / undefined row is not entitled', () => {
    const clock = createFakeClock();
    expect(isEntitledRow(null, iosPlatform, clock.now())).toBe(false);
    expect(isEntitledRow(undefined, androidPlatform, clock.now())).toBe(false);
  });
});

describe('isEntitledRow — android rows without isActive', () => {
  test("purchaseState 'pending' is not entitled", () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.monthly',
      purchaseState: 'pending',
      purchaseToken: 'token-1',
    };

    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(false);
  });

  test('isSuspendedAndroid:true is not entitled', () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.monthly',
      purchaseState: 'purchased',
      purchaseToken: 'token-1',
      isSuspendedAndroid: true,
    };

    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(false);
  });

  test("purchaseState 'purchased' with a purchaseToken is entitled", () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.monthly',
      purchaseState: 'purchased',
      purchaseToken: 'token-1',
    };

    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(true);
  });
});

describe('isEntitledRow — auto-renew never gates access', () => {
  test('a missing autoRenewingAndroid does not read as expired', () => {
    const clock = createFakeClock();
    const iosRow: EntitlementRow = {
      productId: 'pro.yearly',
      expirationDateIOS: clock.now() + 10 * DAY,
    };
    const androidRow: EntitlementRow = {
      productId: 'pro.monthly',
      purchaseState: 'purchased',
      purchaseToken: 'token-1',
    };

    expect(isEntitledRow(iosRow, iosPlatform, clock.now())).toBe(true);
    expect(isEntitledRow(androidRow, androidPlatform, clock.now())).toBe(true);
  });

  test('autoRenewingAndroid:false still keeps the paid period', () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.monthly',
      purchaseState: 'purchased',
      purchaseToken: 'token-1',
      autoRenewingAndroid: false,
      isAutoRenewing: false,
    };

    expect(isEntitledRow(row, androidPlatform, clock.now())).toBe(true);
  });
});

describe('isEntitledRow — expiry without a store verdict', () => {
  test('a past expirationDateIOS is not entitled when isActive is absent', () => {
    const clock = createFakeClock();
    const row: EntitlementRow = {
      productId: 'pro.yearly',
      expirationDateIOS: clock.now() - HOUR,
    };

    expect(isEntitledRow(row, iosPlatform, clock.now())).toBe(false);
  });

  test('a null expirationDateIOS never reads as expired', () => {
    const clock = createFakeClock();
    const iosRow: EntitlementRow = {
      productId: 'pro.yearly',
      expirationDateIOS: null,
    };
    const androidRow: EntitlementRow = {
      productId: 'pro.monthly',
      expirationDateIOS: null,
      purchaseToken: 'token-1',
    };

    expect(isEntitledRow(iosRow, iosPlatform, clock.now())).toBe(true);
    expect(isEntitledRow(androidRow, androidPlatform, clock.now())).toBe(true);
  });
});

describe('pickEntitlement', () => {
  test('picks the row expiring last, in either input order', () => {
    const clock = createFakeClock();
    const soon: EntitlementRow = {
      productId: 'pro.monthly',
      isActive: true,
      expirationDateIOS: clock.now() + 3 * DAY,
    };
    const later: EntitlementRow = {
      productId: 'pro.yearly',
      isActive: true,
      expirationDateIOS: clock.now() + 300 * DAY,
    };

    const first = pickEntitlement([soon, later], iosPlatform, clock, 'store');
    expect(first.status).toBe('entitled');
    expect(first.productId).toBe('pro.yearly');
    expect(first.expiresAt).toBe(clock.now() + 300 * DAY);

    const second = pickEntitlement([later, soon], iosPlatform, clock, 'store');
    expect(second.productId).toBe('pro.yearly');
    expect(second.expiresAt).toBe(clock.now() + 300 * DAY);
  });

  test('ignores rows that are not entitled when choosing the winner', () => {
    const clock = createFakeClock();
    const lapsed: EntitlementRow = {
      productId: 'pro.lifetime-looking',
      isActive: false,
      expirationDateIOS: clock.now() + 999 * DAY,
    };
    const live: EntitlementRow = {
      productId: 'pro.monthly',
      isActive: true,
      expirationDateIOS: clock.now() + 2 * DAY,
    };

    const result = pickEntitlement([lapsed, live], iosPlatform, clock, 'store');

    expect(result.status).toBe('entitled');
    expect(result.productId).toBe('pro.monthly');
    expect(result.expiresAt).toBe(clock.now() + 2 * DAY);
  });

  test('zero rows yields not-entitled with a null expiresAt', () => {
    const clock = createFakeClock();

    const result = pickEntitlement([], androidPlatform, clock, 'store');

    expect(result.status).toBe('not-entitled');
    expect(result.expiresAt).toBeNull();
    expect(result.productId).toBeNull();
    expect(result.willRenew).toBeNull();
    expect(result.source).toBe('store');
    expect(result.checkedAt).toBe(clock.now());
  });

  test('reports willRenew without gating entitlement on it', () => {
    const clock = createFakeClock();

    const cancelled = pickEntitlement(
      [
        {
          productId: 'pro.monthly',
          isActive: true,
          autoRenewingAndroid: false,
          expirationDateIOS: clock.now() + 5 * DAY,
        },
      ],
      androidPlatform,
      clock,
      'store'
    );
    expect(cancelled.status).toBe('entitled');
    expect(cancelled.willRenew).toBe(false);

    const renewing = pickEntitlement(
      [
        {
          productId: 'pro.yearly',
          isActive: true,
          isAutoRenewing: true,
          expirationDateIOS: clock.now() + 5 * DAY,
        },
      ],
      iosPlatform,
      clock,
      'store'
    );
    expect(renewing.status).toBe('entitled');
    expect(renewing.willRenew).toBe(true);

    const unreported = pickEntitlement(
      [
        {
          productId: 'pro.yearly',
          isActive: true,
          expirationDateIOS: clock.now() + 5 * DAY,
        },
      ],
      iosPlatform,
      clock,
      'store'
    );
    expect(unreported.willRenew).toBeNull();
  });
});

describe('applyPurchase', () => {
  test('grants when the store reports no expiry, and that is not "expired"', () => {
    const clock = createFakeClock();

    const granted = applyPurchase(
      { productId: 'pro.monthly', purchaseToken: 'token-1' },
      androidPlatform,
      clock
    );

    expect(granted.status).toBe('entitled');
    expect(granted.productId).toBe('pro.monthly');
    expect(granted.expiresAt).toBeNull();
    expect(granted.source).toBe('purchase');
    expect(granted.checkedAt).toBe(clock.now());

    clock.advance(400 * DAY);
    expect(applyLocalExpiry(granted, clock.now()).status).toBe('entitled');
  });

  test('carries the reported expiry and auto-renew preference', () => {
    const clock = createFakeClock();

    const granted = applyPurchase(
      {
        productId: 'pro.yearly',
        expirationDateIOS: clock.now() + 365 * DAY,
        isAutoRenewing: false,
      },
      iosPlatform,
      clock
    );

    expect(granted.expiresAt).toBe(clock.now() + 365 * DAY);
    expect(granted.willRenew).toBe(false);
    expect(granted.status).toBe('entitled');
  });
});

describe('applyLocalExpiry — the 16-day grace window', () => {
  test('one hour past expiry stays entitled', () => {
    const clock = createFakeClock();
    const record = entitledAt(clock.now(), { expiresAt: clock.now() - HOUR });

    expect(applyLocalExpiry(record, clock.now()).status).toBe('entitled');
  });

  test('fifteen days past expiry still stays entitled', () => {
    const clock = createFakeClock();
    const record = entitledAt(clock.now(), {
      expiresAt: clock.now() - 15 * DAY,
    });

    expect(applyLocalExpiry(record, clock.now()).status).toBe('entitled');
  });

  test('seventeen days past expiry lapses and keeps expiresAt on the record', () => {
    const clock = createFakeClock();
    const expiresAt = clock.now() - 17 * DAY;
    const record = entitledAt(clock.now(), { expiresAt });

    const lapsed = applyLocalExpiry(record, clock.now());

    expect(lapsed.status).toBe('not-entitled');
    expect(lapsed.expiresAt).toBe(expiresAt);
    expect(lapsed.productId).toBe('pro.yearly');
    expect(DEFAULT_GRACE_MS).toBe(16 * DAY);
  });

  test('a null expiresAt never lapses', () => {
    const clock = createFakeClock();
    const record = entitledAt(clock.now(), { expiresAt: null });

    clock.advance(1000 * DAY);
    const result = applyLocalExpiry(record, clock.now());

    expect(result).toBe(record);
    expect(result.status).toBe('entitled');
  });

  test('a non-entitled entitlement is returned unchanged', () => {
    const clock = createFakeClock();
    const unknown: Entitlement = {
      status: 'unknown',
      productId: null,
      expiresAt: clock.now() - 900 * DAY,
      willRenew: null,
      source: 'cache',
      checkedAt: null,
    };

    const result = applyLocalExpiry(unknown, clock.now());

    expect(result).toBe(unknown);
    expect(result.status).toBe('unknown');
  });
});

describe('encodeRecord / decodeRecord', () => {
  test('round-trips every field and marks the decoded copy as cache', () => {
    const clock = createFakeClock();
    const record: Entitlement = {
      status: 'entitled',
      productId: 'pro.yearly',
      expiresAt: clock.now() + 30 * DAY,
      willRenew: false,
      source: 'purchase',
      checkedAt: clock.now(),
    };

    const decoded = decodeRecord(encodeRecord(record));

    expect(decoded).toEqual({ ...record, source: 'cache' });
  });

  test('round-trips a not-entitled record', () => {
    const clock = createFakeClock();
    const record: Entitlement = {
      status: 'not-entitled',
      productId: null,
      expiresAt: null,
      willRenew: null,
      source: 'store',
      checkedAt: clock.now(),
    };

    expect(decodeRecord(encodeRecord(record))).toEqual({
      ...record,
      source: 'cache',
    });
  });

  test("a v1 {isSubscribed:false} decodes to 'unknown', not 'not-entitled'", () => {
    const clock = createFakeClock();
    const v1 = JSON.stringify({
      isSubscribed: false,
      expiresAt: clock.now() - 2 * DAY,
    });

    const decoded = decodeRecord(v1);

    expect(decoded?.status).toBe('unknown');
    expect(decoded?.expiresAt).toBe(clock.now() - 2 * DAY);
    expect(decoded?.source).toBe('cache');
  });

  test("a v1 {isSubscribed:true} decodes to 'entitled'", () => {
    const clock = createFakeClock();
    const v1 = JSON.stringify({
      isSubscribed: true,
      productId: 'pro.yearly',
      expiresAt: clock.now() + 2 * DAY,
    });

    const decoded = decodeRecord(v1);

    expect(decoded?.status).toBe('entitled');
    expect(decoded?.productId).toBe('pro.yearly');
    expect(decoded?.expiresAt).toBe(clock.now() + 2 * DAY);
  });

  test('null input, malformed JSON, and an unknown status decode to null', () => {
    expect(decodeRecord(null)).toBeNull();
    expect(decodeRecord('')).toBeNull();
    expect(decodeRecord('{not json')).toBeNull();
    expect(decodeRecord('null')).toBeNull();
    expect(decodeRecord('"entitled"')).toBeNull();
    expect(decodeRecord(JSON.stringify({ v: 2, status: 'trialing' }))).toBeNull();
    expect(decodeRecord(JSON.stringify({ v: 9, foo: 'bar' }))).toBeNull();
  });
});
