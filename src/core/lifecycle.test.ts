import { describe, expect, test } from 'bun:test';

import { createIapCore, type IapCore, type IapCoreConfig } from './createIapCore';
import { encodeRecord } from './entitlement';
import { classifyStoreError } from './errors';
import type { Entitlement, RawActiveSubscription, RawPurchase } from './types';
import {
  androidPlatform,
  createFakeClock,
  createFakeIapPort,
  createMemoryStorage,
  iosPlatform,
  storeError,
  type FakeClock,
  type FakeIapPort,
  type MemoryStorage,
} from '../testing/fakes';

const KEY = 'test-entitlement';
const PRODUCT = 'pro.monthly';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** `set()` persists with `void persist(next)`, so the write lands a tick later. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Harness {
  core: IapCore;
  iap: FakeIapPort;
  storage: MemoryStorage;
  clock: FakeClock;
}

function setup(overrides: Partial<IapCoreConfig> = {}): Harness {
  const iap = createFakeIapPort();
  const storage = createMemoryStorage();
  const clock = createFakeClock();
  const core = createIapCore({
    iap,
    platform: iosPlatform,
    productIds: [PRODUCT],
    storage,
    clock,
    storageKey: KEY,
    ...overrides,
  });
  return { core, iap, storage, clock };
}

function activeRow(expiresAt: number): RawActiveSubscription {
  return {
    productId: PRODUCT,
    isActive: true,
    expirationDateIOS: expiresAt,
    isAutoRenewing: true,
  };
}

function seed(storage: MemoryStorage, entitlement: Partial<Entitlement>): void {
  storage.data.set(
    KEY,
    encodeRecord({
      status: 'entitled',
      productId: PRODUCT,
      expiresAt: null,
      willRenew: true,
      source: 'store',
      checkedAt: null,
      ...entitlement,
    })
  );
}

function persistedStatus(storage: MemoryStorage): unknown {
  const raw = storage.data.get(KEY);
  return raw ? (JSON.parse(raw) as Record<string, unknown>).status : undefined;
}

describe('a fresh core', () => {
  test('is unknown and has written nothing to storage', async () => {
    const { core, storage } = setup();
    await flush();

    expect(core.getEntitlement().status).toBe('unknown');
    expect(core.getEntitlement().source).toBe('none');
    // The old kit wrote `isSubscribed:false` on mount and destroyed the
    // persisted entitlement before the store had answered.
    expect(storage.data.size).toBe(0);
  });
});

describe('refreshEntitlement', () => {
  test('entitles, notifies, and persists when the store reports an active row', async () => {
    const { core, iap, storage, clock } = setup();
    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];

    const seen: Entitlement[] = [];
    core.subscribe((entitlement) => seen.push(entitlement));

    const result = await core.refreshEntitlement();
    await flush();

    expect(result.status).toBe('entitled');
    expect(result.productId).toBe(PRODUCT);
    expect(result.source).toBe('store');
    expect(core.getEntitlement().status).toBe('entitled');
    expect(seen.map((e) => e.status)).toEqual(['entitled']);
    expect(persistedStatus(storage)).toBe('entitled');
  });

  test('leaves an entitled state, its listeners, and storage alone when the store rejects', async () => {
    const { core, iap, storage, clock } = setup();
    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];
    const before = await core.refreshEntitlement();
    await flush();
    const persistedBefore = storage.data.get(KEY);

    let notifications = 0;
    core.subscribe(() => {
      notifications += 1;
    });

    // Offline, not "no subscription". Collapsing the two downgrades a payer.
    iap.script.activeSubscriptions = storeError('network-error');
    clock.advance(HOUR);
    const after = await core.refreshEntitlement();
    await flush();

    expect(after.status).toBe('entitled');
    expect(after).toEqual(before);
    expect(core.getEntitlement().status).toBe('entitled');
    expect(notifications).toBe(0);
    expect(storage.data.get(KEY)).toBe(persistedBefore);
  });
});

describe('refreshEntitlement with one-time purchases', () => {
  const LIFETIME = 'pro.lifetime';
  const lifetimeRow: RawPurchase = {
    productId: LIFETIME,
    transactionId: 'lifetime-1',
    purchaseState: 'purchased',
    expirationDateIOS: null,
  };

  test('entitles an owned one-time purchase with no subscription active', async () => {
    const { core, iap } = setup({ nonConsumableIds: [LIFETIME] });
    iap.script.activeSubscriptions = [];
    iap.script.availablePurchases = [
      lifetimeRow,
      { ...lifetimeRow, productId: 'someone.elses', transactionId: 'x' },
    ];

    const result = await core.refreshEntitlement();

    expect(result.status).toBe('entitled');
    expect(result.productId).toBe(LIFETIME);
    expect(result.expiresAt).toBeNull();
  });

  /* The subscriptions query alone answering "none" is not proof: the purchase
   * that entitles this user lives in the query that failed. */
  test('a failed purchases query cannot revoke a one-time purchase', async () => {
    const { core, iap, storage } = setup({ nonConsumableIds: [LIFETIME] });
    iap.script.availablePurchases = [lifetimeRow];
    await core.refreshEntitlement();
    await flush();
    const persistedBefore = storage.data.get(KEY);

    iap.script.activeSubscriptions = [];
    iap.script.availablePurchases = storeError('network-error');
    const after = await core.refreshEntitlement();
    await flush();

    expect(after.status).toBe('entitled');
    expect(storage.data.get(KEY)).toBe(persistedBefore);
  });

  test('a subscriptions-only core never asks for purchases', async () => {
    const { core, iap } = setup();
    await core.refreshEntitlement();

    expect(iap.calls.getAvailablePurchases ?? 0).toBe(0);
  });

  test('restore finds a one-time purchase', async () => {
    const { core, iap } = setup({ nonConsumableIds: [LIFETIME] });
    iap.script.availablePurchases = [lifetimeRow];

    const outcome = await core.restore();

    expect(outcome.status).toBe('restored');
    expect(core.getEntitlement().productId).toBe(LIFETIME);
  });
});

describe('hydrate', () => {
  test('seeds the status from a persisted record', async () => {
    const { core, storage, clock } = setup();
    seed(storage, { expiresAt: clock.now() + 30 * DAY });

    const seen: Entitlement[] = [];
    core.subscribe((entitlement) => seen.push(entitlement));

    const hydrated = await core.hydrate();

    expect(hydrated.status).toBe('entitled');
    expect(hydrated.productId).toBe(PRODUCT);
    expect(hydrated.source).toBe('cache');
    expect(core.getEntitlement().status).toBe('entitled');
    expect(seen.map((e) => e.status)).toEqual(['entitled']);
  });

  test('does not overwrite a status a live store answer already set', async () => {
    const { core, iap, storage, clock } = setup();
    seed(storage, { status: 'not-entitled', productId: null, expiresAt: null });

    // Keep the stale negative on disk: the write the store answer triggers fails.
    storage.failWrites = true;
    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];
    await core.refreshEntitlement();
    await flush();
    storage.failWrites = false;
    expect(persistedStatus(storage)).toBe('not-entitled');

    let notifications = 0;
    core.subscribe(() => {
      notifications += 1;
    });

    const hydrated = await core.hydrate();

    expect(hydrated.status).toBe('entitled');
    expect(hydrated.source).toBe('store');
    expect(hydrated.productId).toBe(PRODUCT);
    expect(notifications).toBe(0);
  });

  test('expires a record 17 days past its expiry', async () => {
    const { core, storage, clock } = setup();
    seed(storage, { expiresAt: clock.now() - 17 * DAY });

    const hydrated = await core.hydrate();

    expect(hydrated.status).toBe('not-entitled');
    expect(core.getEntitlement().status).toBe('not-entitled');
  });

  test('keeps a record one hour past its expiry inside the grace window', async () => {
    const { core, storage, clock } = setup();
    seed(storage, { expiresAt: clock.now() - HOUR });

    const hydrated = await core.hydrate();

    // Apple keeps a subscription through billing retry; revoking at expiresAt
    // cuts off users the store still considers subscribed.
    expect(hydrated.status).toBe('entitled');
    expect(core.getEntitlement().status).toBe('entitled');
  });
});

describe('a store-delivered purchase', () => {
  const askToBuy: RawPurchase = {
    id: 'tx-ask-to-buy',
    productId: PRODUCT,
    transactionId: 'tx-ask-to-buy',
    isAutoRenewing: true,
  };

  test('entitles, notifies, reports purchased, and finishes the transaction', async () => {
    const { core, iap, storage } = setup();
    await core.connect();

    const seen: Entitlement[] = [];
    core.subscribe((entitlement) => seen.push(entitlement));
    const outcomes: unknown[] = [];
    core.onPurchaseEvent((outcome) => outcomes.push(outcome));

    // Ask to Buy settles here and nowhere else — no relaunch, no promise.
    iap.emitPurchase(askToBuy);
    await flush();

    expect(core.getEntitlement().status).toBe('entitled');
    expect(core.getEntitlement().productId).toBe(PRODUCT);
    expect(core.getEntitlement().source).toBe('purchase');
    expect(seen.map((e) => e.status)).toEqual(['entitled']);
    expect(outcomes).toEqual([
      { status: 'purchased', productId: PRODUCT, purchase: askToBuy, proof: null },
    ]);
    expect(iap.calls.finishTransaction).toBe(1);
    expect(
      (iap.args.finishTransaction[0] as { purchase: RawPurchase }).purchase.id
    ).toBe('tx-ask-to-buy');
    expect(persistedStatus(storage)).toBe('entitled');
  });

  test('reports the StoreKit JWS it arrived with as proof', async () => {
    const { core, iap } = setup();
    await core.connect();

    const outcomes: unknown[] = [];
    core.onPurchaseEvent((outcome) => outcomes.push(outcome));

    iap.emitPurchase({ ...askToBuy, purchaseToken: 'signed-jws' });
    await flush();

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      status: 'purchased',
      proof: { platform: 'ios', signedTransaction: 'signed-jws' },
    });
  });

  test('entitles without finishing when deferFinish is set', async () => {
    const { core, iap } = setup({ deferFinish: true });
    await core.connect();

    iap.emitPurchase(askToBuy);
    await flush();

    expect(core.getEntitlement().status).toBe('entitled');
    expect(iap.calls.finishTransaction).toBeUndefined();
  });

  /* StoreKit replays every unfinished transaction on `Transaction.updates` at
   * launch. A subscription that lapsed months ago arrives looking exactly like
   * a fresh one, so granting on arrival resurrects a dead entitlement. */
  test('a replayed transaction that already lapsed grants nothing, yet is still finished', async () => {
    const { core, iap, storage, clock } = setup();
    await core.connect();

    const outcomes: unknown[] = [];
    core.onPurchaseEvent((outcome) => outcomes.push(outcome));

    iap.emitPurchase({
      id: 'tx-lapsed',
      productId: PRODUCT,
      transactionId: 'tx-lapsed',
      expirationDateIOS: clock.now() - 400 * DAY,
    });
    await flush();

    expect(core.getEntitlement().status).toBe('unknown');
    expect(outcomes).toEqual([]);
    expect(storage.data.size).toBe(0);
    // It raises no event, so nobody else can acknowledge it — and an
    // unfinished transaction is replayed at every launch forever.
    expect(iap.calls.finishTransaction).toBe(1);
  });

  test('a lapsed replay cannot overwrite the store`s own negative answer', async () => {
    const { core, iap, clock } = setup();
    iap.script.activeSubscriptions = [];
    await core.refreshEntitlement();
    await core.connect();
    expect(core.getEntitlement().status).toBe('not-entitled');

    iap.emitPurchase({
      id: 'tx-lapsed-2',
      productId: PRODUCT,
      transactionId: 'tx-lapsed-2',
      expirationDateIOS: clock.now() - 400 * DAY,
    });
    await flush();

    expect(core.getEntitlement().status).toBe('not-entitled');
  });

  test('reports a user-cancelled store error as cancelled, not failed', async () => {
    const { core, iap } = setup();
    await core.connect();

    const outcomes: { status: string }[] = [];
    core.onPurchaseEvent((outcome) => outcomes.push(outcome));

    iap.emitError(storeError('user-cancelled', 'The user cancelled.'));
    await flush();

    expect(outcomes.map((o) => o.status)).toEqual(['cancelled']);
  });
});

describe('connect', () => {
  test('reports failure, holds unknown, and retries the store on the next call', async () => {
    const { core, iap, storage } = setup();
    iap.script.initConnection = storeError('service-disconnected');

    const first = await core.connect();
    await flush();

    expect(first.ok).toBe(false);
    expect(core.getEntitlement().status).toBe('unknown');
    expect(storage.data.size).toBe(0);

    // A transient failure must not permanently kill the store.
    const second = await core.connect();
    expect(second.ok).toBe(false);
    expect(iap.calls.initConnection).toBe(2);
  });

  test('initialises once and binds exactly one listener pair', async () => {
    const { core, iap } = setup();

    await core.connect();
    await core.connect();

    expect(iap.calls.initConnection).toBe(1);
    expect(iap.calls.purchaseUpdatedListener).toBe(1);
    expect(iap.calls.purchaseErrorListener).toBe(1);
    expect(iap.listenerCount).toBe(2);
  });

  /* Play disconnects its billing client on its own schedule. Holding the
   * resolved connection forever left the user unable to buy or refresh until
   * the app was killed, because nothing called `initConnection` again. */
  test('re-establishes a dropped connection without rebinding the listeners', async () => {
    const { core, iap, clock } = setup();
    await core.connect();
    expect(iap.calls.initConnection).toBe(1);

    iap.script.activeSubscriptions = storeError('service-disconnected');
    await core.refreshEntitlement();

    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];
    const after = await core.refreshEntitlement();

    expect(iap.calls.initConnection).toBe(2);
    expect(after.status).toBe('entitled');
    expect(iap.calls.purchaseUpdatedListener).toBe(1);
    expect(iap.listenerCount).toBe(2);
  });

  test('a rejection the store meant does not throw the connection away', async () => {
    const { core, iap } = setup();
    await core.connect();

    // `teapot-error` is the store answering, not the store being unreachable.
    iap.script.activeSubscriptions = storeError('teapot-error');
    await core.refreshEntitlement();
    await core.refreshEntitlement();

    expect(iap.calls.initConnection).toBe(1);
  });
});

describe('dispose', () => {
  test('removes the store listeners so a later purchase changes nothing', async () => {
    const { core, iap } = setup();
    await core.connect();
    expect(iap.listenerCount).toBe(2);

    const outcomes: unknown[] = [];
    core.onPurchaseEvent((outcome) => outcomes.push(outcome));

    await core.dispose();
    expect(iap.listenerCount).toBe(0);

    iap.emitPurchase({ id: 'tx-late', productId: PRODUCT });
    await flush();

    expect(core.getEntitlement().status).toBe('unknown');
    expect(outcomes).toEqual([]);
    expect(iap.calls.finishTransaction).toBeUndefined();
  });
});

describe('purchase', () => {
  test('fails without reaching requestPurchase when the store cannot connect', async () => {
    const { core, iap } = setup();
    iap.script.initConnection = storeError('service-disconnected');

    const outcome = await core.purchase(PRODUCT);

    expect(outcome.status).toBe('failed');
    expect(outcome.productId).toBe(PRODUCT);
    expect(iap.calls.requestPurchase).toBeUndefined();
  });
});

describe('restore', () => {
  test('downgrades an entitled state when the store reports nothing to restore', async () => {
    const { core, iap, storage, clock } = setup();
    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];
    await core.refreshEntitlement();
    await flush();
    expect(core.getEntitlement().status).toBe('entitled');

    // The store answered, and the answer is authoritative.
    iap.script.activeSubscriptions = [];
    iap.script.availablePurchases = [];
    const outcome = await core.restore();
    await flush();

    expect(outcome.status).toBe('nothing-to-restore');
    expect(core.getEntitlement().status).toBe('not-entitled');
    expect(persistedStatus(storage)).toBe('not-entitled');
  });

  /* Tapping Restore while the authoritative query is down used to write an
   * authoritative negative and downgrade the subscriber who tapped it. */
  test('a partly failed restore leaves an entitled state and its record alone', async () => {
    const { core, iap, storage, clock } = setup();
    iap.script.activeSubscriptions = [activeRow(clock.now() + 30 * DAY)];
    await core.refreshEntitlement();
    await flush();
    const persistedBefore = storage.data.get(KEY);

    iap.script.activeSubscriptions = storeError('service-disconnected');
    iap.script.availablePurchases = [];
    const outcome = await core.restore();
    await flush();

    expect(outcome.status).toBe('store-unavailable');
    expect(core.getEntitlement().status).toBe('entitled');
    expect(storage.data.get(KEY)).toBe(persistedBefore);
  });
});

describe('checkIntroEligibility', () => {
  test('returns null, never false, when the store call rejects', async () => {
    const { core, iap } = setup({ subscriptionGroupId: 'group.pro' });
    iap.script.introEligible = storeError('network-error');

    const eligible = await core.checkIntroEligibility();

    // false would hide a trial the user is entitled to; null means "unknown".
    expect(eligible).toBeNull();
    expect(eligible).not.toBe(false);
  });

  /* Play has no eligibility probe, but `introOffer.ts` does read a free trial
   * phase off an Android product. `false` would deny a trial the user has. */
  test('returns null off iOS — undetermined, not ineligible', async () => {
    const { core } = setup({
      platform: androidPlatform,
      subscriptionGroupId: 'group.pro',
    });

    const eligible = await core.checkIntroEligibility();

    expect(eligible).toBeNull();
    expect(eligible).not.toBe(false);
  });
});

describe('classifyStoreError', () => {
  test('a user cancellation is cancelled', () => {
    expect(classifyStoreError(storeError('user-cancelled')).class).toBe(
      'cancelled'
    );
  });

  test('a deferred payment is pending', () => {
    expect(classifyStoreError(storeError('deferred-payment')).class).toBe(
      'pending'
    );
  });

  test('an owned product is already-owned', () => {
    expect(classifyStoreError(storeError('already-owned')).class).toBe(
      'already-owned'
    );
  });

  test('a network error is unavailable, not a negative answer', () => {
    expect(classifyStoreError(storeError('network-error')).class).toBe(
      'unavailable'
    );
  });

  test('a disconnected service is unavailable', () => {
    expect(classifyStoreError(storeError('service-disconnected')).class).toBe(
      'unavailable'
    );
  });

  test('a codeless "Unsupported platform" rejection is unavailable', () => {
    expect(classifyStoreError(new Error('Unsupported platform: web')).class).toBe(
      'unavailable'
    );
  });

  test('an unrecognised code is failed', () => {
    expect(
      classifyStoreError(storeError('teapot-error', 'The store fell over.')).class
    ).toBe('failed');
  });
});
