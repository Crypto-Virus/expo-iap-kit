import { describe, expect, test } from 'bun:test';
import { createExpoIapPort } from './expoIap';
import type { Fetch, RawRow, StorePort } from './ports';
import { memoryStorage } from './ports';
import { createPurchases } from './purchases';
import type { ProductConfig, PurchaseEvent, StoragePort } from './types';
import {
  appleTxn,
  createFakeRevenuRat,
  createFakeStore,
  DAY,
  playTxn,
  purchaseFor,
  testDeps,
  type FakeStore,
} from '../testing/fakes';
import { createFakeExpoIap4Android } from '../testing/fakeExpoIap';

/*
 * The kit contract's conformance scenarios (§13) against a fake store and a
 * fake RevenuRat, plus the money paths around them.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const PRODUCTS: ProductConfig[] = [
  { id: 'pro_weekly', type: 'auto_renewable', entitlements: ['pro'], fallbackPrice: { displayPrice: '$4.99', price: 4.99, currency: 'USD' } },
  { id: 'pro_yearly', type: 'auto_renewable', entitlements: ['pro'] },
  { id: 'pro_lifetime', type: 'non_consumable', entitlements: ['pro'] },
  { id: 'gems_100', type: 'consumable' },
];
const CATALOG = {
  pro_weekly: { type: 'auto_renewable', entitlement: 'pro' },
  pro_yearly: { type: 'auto_renewable', entitlement: 'pro' },
  pro_lifetime: { type: 'non_consumable', entitlement: 'pro' },
  gems_100: { type: 'consumable' },
} as const;

function storeProducts(os: 'ios' | 'android'): RawRow[] {
  const price = (id: string, amount: number) => ({ id, displayPrice: `$${amount}`, price: amount, currency: 'USD' });
  if (os === 'ios') {
    const sub = (id: string, amount: number, unit: string) => ({
      ...price(id, amount),
      subscriptionPeriodUnitIOS: unit,
      subscriptionPeriodNumberIOS: '1',
      subscriptionGroupIdIOS: 'group',
      subscriptionOffers: [{ id: 'intro', type: 'introductory', paymentMode: 'free-trial', period: { unit: 'day', value: 3 }, periodCount: 1 }],
    });
    return [sub('pro_weekly', 4.99, 'week'), sub('pro_yearly', 39.99, 'year'), price('pro_lifetime', 99.99), price('gems_100', 1.99)];
  }
  const sub = (id: string, amount: number, unit: string) => ({
    ...price(id, amount),
    subscriptionOffers: [
      { id: 'base', basePlanIdAndroid: 'base', offerTokenAndroid: `${id}-base-token`, paymentMode: 'pay-as-you-go', period: { unit, value: 1 } },
      { id: 'trial', basePlanIdAndroid: 'base', offerTokenAndroid: `${id}-trial-token`, paymentMode: 'free-trial', period: { unit: 'day', value: 3 }, periodCount: 1 },
    ],
  });
  return [sub('pro_weekly', 4.99, 'week'), sub('pro_yearly', 39.99, 'year'), price('pro_lifetime', 99.99), price('gems_100', 1.99)];
}

function setup(
  os: 'ios' | 'android',
  opts: { storage?: StoragePort; store?: FakeStore; port?: StorePort; server?: ReturnType<typeof createFakeRevenuRat>; now?: number; products?: ProductConfig[] } = {}
) {
  const store = opts.store ?? createFakeStore(os, storeProducts(os));
  const ctx = { hold: null as null | ((url: string) => boolean), release: Promise.resolve(), fail: null as null | ((url: string) => boolean) };
  const fetch: Fetch = async (url, init) => {
    if (ctx.hold?.(url)) await ctx.release;
    if (ctx.fail?.(url)) return new Response('{"code":"unavailable"}', { status: 503 });
    return server.fetch(url, init);
  };
  const deps = testDeps({ os, store: opts.port ?? store, fetch, storage: opts.storage, now: opts.now });
  const server = opts.server ?? createFakeRevenuRat({ catalog: CATALOG, now: () => deps.clock.now });
  const events: { name: string; props: Record<string, unknown> }[] = [];
  const purchases: PurchaseEvent[] = [];
  const kit = createPurchases(
    { apiKey: 'pk_test', baseUrl: 'https://revenurat.test', products: opts.products ?? PRODUCTS, analytics: (name, props) => events.push({ name, props }) },
    deps
  );
  kit.onPurchase((e) => purchases.push(e));
  const receipts = () => server.calls.filter((c) => c.path === '/v1/receipts');
  return { kit, store, server, deps, events, purchases, receipts, ctx };
}

/** The same phone launched again: same storage, store contents and server, new process. */
function relaunch(prev: ReturnType<typeof setup>, products?: ProductConfig[]) {
  const store = createFakeStore(prev.deps.os, prev.store.products);
  store.owned = prev.store.owned;
  store.unfinished = prev.store.unfinished;
  return setup(prev.deps.os, { storage: prev.deps.storage, store, server: prev.server, now: prev.deps.clock.now, products });
}

/** Analytics never carry the account id, a token, a JWS or a transaction id. */
function expectCleanAnalytics(events: { props: Record<string, unknown> }[]) {
  const text = JSON.stringify(events);
  expect(text).not.toContain(A);
  expect(text).not.toContain(B);
  expect(text).not.toContain('jws.');
  expect(text).not.toContain('play-token');
}

describe('conformance (contract §13)', () => {
  test('1. RevenuRat down at purchase: queued, unfinished, provisional grant; relaunch records and finishes it once, even after its product left the config', async () => {
    const t = setup('ios');
    t.store.onRequest = async (request) => {
      const row = purchaseFor('ios', request);
      t.store.unfinished.push(row);
      return [row];
    };
    await t.kit.setAccount(A);
    t.server.down = true;

    expect(await t.kit.purchase('pro_weekly')).toEqual({ status: 'queued', productId: 'pro_weekly' });
    await t.kit.idle();
    const request = t.store.requests[0] as { request: { apple: RawRow } };
    expect(request.request.apple).toMatchObject({ appAccountToken: A, andDangerouslyFinishTransactionAutomatically: false });
    expect(t.store.finished).toHaveLength(0);
    expect(t.kit.getState()).toMatchObject({ status: 'active', entitlements: { pro: { active: true, productId: 'pro_weekly' } } });

    t.server.down = false;
    const before = t.receipts().length;
    // The next version stopped selling it (a promo SKU removed) while the purchase was still queued.
    const next = relaunch(t, PRODUCTS.filter((p) => p.id !== 'pro_weekly'));
    await next.kit.setAccount(A);
    await next.kit.idle();
    expect(next.receipts().length - before).toBe(1);
    expect(next.store.finished).toHaveLength(1);
    expect(next.kit.getState()).toMatchObject({ status: 'active', source: 'revenurat' });
    expect(next.purchases).toEqual([expect.objectContaining({ productId: 'pro_weekly', productType: 'auto_renewable', accountId: A, via: 'queue' })]);
    // The auto restore after the flush still ran.
    expect(next.server.calls.at(-1)).toMatchObject({ method: 'GET', path: `/v1/subscribers/${A}` });
    expect([...t.events, ...next.events].filter((e) => e.name === 'iap_purchase_completed')).toHaveLength(1);
    expectCleanAnalytics([...t.events, ...next.events]);
  });

  test('2. the promise and the listener deliver the same transaction: one POST, one finish, one onPurchase', async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);
    let row: RawRow = {};
    t.store.onRequest = async (request) => {
      row = purchaseFor('ios', request);
      t.store.emit(row); // during the call
      return [row]; // and on the promise
    };
    // and again while the POST is in flight
    t.server.receiptReply = () => {
      t.store.emit(row);
      return undefined;
    };

    expect((await t.kit.purchase('pro_weekly')).status).toBe('purchased');
    t.store.emit(row); // and once more after it was finished
    await t.kit.idle();

    expect(t.receipts()).toHaveLength(1);
    expect(t.store.finished).toHaveLength(1);
    expect(t.purchases).toHaveLength(1);
  });

  test('3. delivered before setAccount: nothing finished; then recorded under its stamp, not the current account', async () => {
    const t = setup('ios');
    const row = appleTxn('pro_lifetime', { appAccountToken: A });
    t.store.unfinished.push(row);
    t.store.emit(row);
    await t.kit.idle();
    expect(t.receipts()).toHaveLength(0);
    expect(t.store.finished).toHaveLength(0);

    await t.kit.setAccount(B);
    await t.kit.idle();
    expect(t.receipts().map((c) => c.body?.app_user_id)).toEqual([A]);
    expect(t.store.finished).toHaveLength(1);
    // B's state shows nothing of A's.
    expect(t.kit.getState()).toMatchObject({ accountId: B, status: 'inactive', entitlements: {} });
  });

  test('4. Ask to Buy: pending, no grant, nothing sent; approval through the listener records it', async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);
    t.store.onRequest = async () => {
      throw Object.assign(new Error('Ask to Buy'), { code: 'deferred-payment' });
    };

    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'pending', productId: 'pro_yearly' });
    expect(t.receipts()).toHaveLength(0);
    expect(t.kit.getState().status).toBe('inactive');

    t.store.emit(appleTxn('pro_yearly', { appAccountToken: A }));
    await t.kit.idle();
    expect(t.receipts()).toHaveLength(1);
    expect(t.store.finished).toHaveLength(1);
    expect(t.purchases).toEqual([expect.objectContaining({ productId: 'pro_yearly', via: 'listener' })]);
    expect(t.kit.getState().status).toBe('active');
  });

  test('5a. Apple: lifetime kept unfinished on 503, consumable finished only after 200, 409 finished as owned_elsewhere', async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);

    t.server.receiptReply = () => ({ status: 503, body: { code: 'product_not_configured' } });
    expect((await t.kit.purchase('pro_lifetime')).status).toBe('queued');
    await t.kit.idle();
    expect(t.store.finished).toHaveLength(0);

    t.server.receiptReply = null;
    t.deps.foreground();
    await t.kit.idle();
    expect(t.store.finished.map((f) => f.row.productId)).toEqual(['pro_lifetime']);

    const gems = await t.kit.purchase('gems_100');
    expect(gems).toMatchObject({ status: 'purchased', purchase: { product_id: 'gems_100' } });
    expect(t.store.finished[1]).toMatchObject({ row: { productId: 'gems_100' }, consumable: true });

    const taken = appleTxn('pro_yearly');
    t.server.grant(taken, B);
    t.store.onRequest = async () => [taken];
    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_yearly' });
    expect(t.store.finished[2].row.transactionId).toBe(taken.transactionId);
    expectCleanAnalytics(t.events);
  });

  test('5b. Play: 409 left unacknowledged and dropped, consumable consumed after 200, subscription left to RevenuRat to acknowledge', async () => {
    const t = setup('android');
    await t.kit.setAccount(A);

    const taken = playTxn('pro_lifetime');
    t.server.grant(taken, B);
    t.store.onRequest = async () => [taken];
    expect((await t.kit.purchase('pro_lifetime')).status).toBe('owned_elsewhere');
    t.deps.foreground();
    await t.kit.idle();
    expect(t.receipts()).toHaveLength(1); // dropped from the queue, never re-sent
    expect(t.store.finished).toHaveLength(0); // Play refunds it after 3 days

    t.store.onRequest = async (request) => [purchaseFor('android', request)];
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    expect((await t.kit.purchase('pro_weekly')).status).toBe('purchased');
    expect(t.store.finished).toEqual([expect.objectContaining({ consumable: true, row: expect.objectContaining({ productId: 'gems_100' }) })]);
  });

  test("6. switch A → B: A's cache deleted, A's late answer ignored, nothing of A's shows for B", async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);
    expect((await t.kit.purchase('pro_lifetime')).status).toBe('purchased');
    expect(JSON.parse((await t.deps.storage.getItem('expo-iap-kit.v1.cache'))!).accountId).toBe(A);

    // A's refresh is still in flight when the account switches.
    let release!: () => void;
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    t.ctx.release = new Promise((resolve) => (release = resolve));
    t.ctx.hold = (url) => url.endsWith(A) && (started(), true);
    t.deps.clock.now += 6 * 60 * 1000;
    t.deps.foreground();
    await inFlight;

    // RevenuRat doesn't answer for B, so A's late answer is the only one that could land.
    t.ctx.fail = (url) => url.includes(B);
    await t.kit.setAccount(B);
    release();
    await t.kit.idle();

    expect(t.server.calls.some((c) => c.method === 'GET' && c.path.endsWith(A))).toBe(true);
    expect(t.kit.getState()).toMatchObject({ accountId: B, status: 'unknown', entitlements: {} });
    expect(await t.deps.storage.getItem('expo-iap-kit.v1.cache')).toBeNull();
  });

  test('7. auto restore finds owned_elsewhere; explicit restore transfers; a second move inside the cooldown reports its date', async () => {
    const t = setup('ios');
    const bought = appleTxn('pro_yearly', { appAccountToken: A });
    t.server.grant(bought, A);
    t.store.owned = [bought];

    await t.kit.setAccount(B);
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ status: 'inactive', ownedElsewhere: ['pro_yearly'] });
    // The store would change that plan and RevenuRat answer 409 after charging: no sheet.
    expect(await t.kit.purchase('pro_weekly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_weekly' });
    expect(t.store.requests).toHaveLength(0);

    const moved = await t.kit.restore({ mode: 'explicit' });
    expect(moved).toMatchObject({ status: 'ok', items: [{ productId: 'pro_yearly', outcome: 'transferred' }] });
    expect(t.kit.getState()).toMatchObject({ status: 'active', ownedElsewhere: [] });

    await t.kit.setAccount(A);
    await t.kit.idle();
    t.deps.clock.now += 10 * DAY;
    const again = await t.kit.restore({ mode: 'explicit' });
    expect(again).toMatchObject({
      status: 'ok',
      items: [{ productId: 'pro_yearly', outcome: 'cooldown', cooldownUntil: new Date(t.deps.clock.now + 20 * DAY).toISOString() }],
    });
    expectCleanAnalytics(t.events);
  });

  test("8. offline launch: the cached grant holds until expiresAt + 3 days; another account's store purchase never grants; a live answer is never capped", async () => {
    const now = 1_800_000_000_000;
    const storage = memoryStorage();
    const pro = { active: true, expiresAt: new Date(now - DAY).toISOString(), productId: 'pro_weekly', store: 'app_store', environment: 'Production', willRenew: true, grace: false };
    await storage.setItem('expo-iap-kit.v1.cache', JSON.stringify({ accountId: A, entitlements: { pro }, savedAt: now - 2 * DAY }));
    const t = setup('ios', { storage, now });
    t.server.down = true;
    t.store.owned = [appleTxn('pro_lifetime', { appAccountToken: B })];

    await t.kit.setAccount(A);
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ status: 'active', source: 'cache', entitlements: { pro: { active: true } } });

    t.deps.clock.now += 2 * DAY + 1;
    t.deps.foreground();
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ status: 'inactive', entitlements: { pro: { active: false } } });

    // The store's own purchase stamped for this account does raise it while RevenuRat is away.
    t.store.owned.push(appleTxn('pro_lifetime', { appAccountToken: A }));
    t.deps.clock.now += 6 * 60 * 1000;
    t.deps.foreground();
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ status: 'active', source: 'store', entitlements: { pro: { productId: 'pro_lifetime' } } });

    // Apple billing grace (16 or 28 days): RevenuRat keeps `expires_at` at the lapsed period end and says active.
    t.server.down = false;
    const lapsed = new Date(t.deps.clock.now - 5 * DAY).toISOString();
    const grace = { active: true, grace: true, expires_at: lapsed, product_id: 'pro_weekly', store: 'app_store', environment: 'Production', will_renew: true };
    t.server.fetch = async () => new Response(JSON.stringify({ entitled: true, entitlements: { pro: grace } }));
    t.deps.clock.now += 6 * 60 * 1000;
    t.deps.foreground();
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ status: 'active', source: 'revenurat', entitlements: { pro: { active: true, grace: true, productId: 'pro_weekly' } } });
  });
});

describe('money paths', () => {
  test('expo-iap 4.x: an unfinished row without a JWS is neither sent nor finished; its Transaction.updates replay records it', async () => {
    const t = setup('ios');
    const row = appleTxn('pro_lifetime', { appAccountToken: A });
    // OpenIAP apple 2.x (expo-iap 4.x) builds these rows with no JWS: `purchaseToken` is the transaction id.
    t.store.unfinished = [{ ...row, purchaseToken: row.transactionId }];

    await t.kit.setAccount(A);
    await t.kit.idle();
    expect(t.receipts()).toHaveLength(0);
    expect(t.store.finished).toHaveLength(0);

    t.store.emit(row);
    await t.kit.idle();
    expect(t.receipts().map((c) => c.body?.signed_transaction)).toEqual([row.purchaseToken]);
    expect(t.store.finished).toHaveLength(1);
    expect(t.kit.getState().status).toBe('active');
  });

  test('another transaction of the product caught while the sheet is open is recorded and finished too', async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);
    const replay = appleTxn('gems_100', { appAccountToken: A });
    t.store.onRequest = async (request) => {
      t.store.emit(replay); // an earlier, unfinished gems purchase replayed during the sheet
      return [purchaseFor('ios', request)];
    };

    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    await t.kit.idle();
    expect(t.receipts()).toHaveLength(2);
    expect(t.store.finished.map((f) => f.row.transactionId)).toContain(replay.transactionId);
    expect(t.purchases).toHaveLength(2);
  });

  /** A's weekly on this Apple ID: a plan change joins A's chain, so the store charges and RevenuRat answers 409. */
  function heldByA(t: ReturnType<typeof setup>) {
    const weekly = appleTxn('pro_weekly', { appAccountToken: A });
    t.server.grant(weekly, A);
    t.store.owned = [weekly];
    t.server.receiptReply = () => ({ status: 409, body: { error: 'owned', code: 'owned_by_other_user' } });
  }

  test("a plan change is not charged while setAccount's auto restore is still in flight: purchase() restores first", async () => {
    const t = setup('ios');
    heldByA(t);
    let release!: () => void;
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    t.ctx.release = new Promise((resolve) => (release = resolve));
    let held = false;
    t.ctx.hold = (url) => url.endsWith('/restore') && !held && ((held = true), started(), true);

    const switched = t.kit.setAccount(B);
    await inFlight;
    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_yearly' });
    expect(t.store.requests).toHaveLength(0);

    release();
    await switched;
    await t.kit.idle();
    expect(t.kit.getState()).toMatchObject({ accountId: B, status: 'inactive', ownedElsewhere: ['pro_weekly'] });
  });

  test('a plan change is not charged after the auto restore failed: foregrounds never restore, purchase() does', async () => {
    const t = setup('ios');
    heldByA(t);
    t.ctx.fail = (url) => url.endsWith('/restore'); // a RevenuRat blip at launch
    await t.kit.setAccount(B);
    await t.kit.idle();
    expect(t.kit.getState().ownedElsewhere).toEqual([]);

    t.ctx.fail = null;
    t.deps.clock.now += 6 * 60 * 1000;
    t.deps.foreground();
    await t.kit.idle();
    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_yearly' });
    expect(t.store.requests).toHaveLength(0);
    expect(t.kit.getState().ownedElsewhere).toEqual(['pro_weekly']);
  });

  test("a restore started for A never lands on B, even when the switch comes during its store query", async () => {
    const t = setup('ios');
    heldByA(t);
    let release!: () => void;
    let started!: () => void;
    const inQuery = new Promise<void>((resolve) => (started = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    t.store.getAvailablePurchases = async () => {
      if (!held) {
        held = true;
        started();
        await gate;
      }
      return t.store.owned;
    };

    const first = t.kit.setAccount(A);
    await inQuery;
    await t.kit.setAccount(B);
    release();
    await first;
    await t.kit.idle();
    // A's answer (A's Pro, nothing owned elsewhere) is not B's.
    expect(t.kit.getState()).toMatchObject({ accountId: B, status: 'inactive', entitlements: {}, ownedElsewhere: ['pro_weekly'] });
    expect(JSON.parse((await t.deps.storage.getItem('expo-iap-kit.v1.cache'))!).entitlements).toEqual({});
    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_yearly' });
    expect(t.store.requests).toHaveLength(0);
  });

  test('a 409 for this account arms the guard: the next plan is not charged too', async () => {
    const t = setup('ios');
    await t.kit.setAccount(B);
    await t.kit.idle();
    // A's lapsed subscription: the store shows nothing to restore, and resubscribing joins A's chain.
    t.server.receiptReply = () => ({ status: 409, body: { error: 'owned', code: 'owned_by_other_user' } });
    expect(await t.kit.purchase('pro_weekly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_weekly' });
    expect(t.kit.getState().ownedElsewhere).toEqual(['pro_weekly']);
    expect(await t.kit.purchase('pro_yearly')).toEqual({ status: 'owned_elsewhere', productId: 'pro_yearly' });
    expect(t.store.requests).toHaveLength(1);

    // A consumable another account's stamp refused can't move: nothing to offer.
    expect(await t.kit.purchase('gems_100')).toEqual({ status: 'owned_elsewhere', productId: 'gems_100' });
    expect(t.kit.getState().ownedElsewhere).toEqual(['pro_weekly']);
  });

  test('Play: a 202 grants nothing; a queued purchase grants only until Google refunds it unacknowledged (3 days)', async () => {
    const t = setup('android');
    await t.kit.setAccount(A);

    t.server.receiptReply = () => ({ status: 202, body: { status: 'pending' } });
    expect(await t.kit.purchase('pro_lifetime')).toEqual({ status: 'pending', productId: 'pro_lifetime' });
    expect(t.kit.getState().status).toBe('inactive');

    // Today's RevenuRat answers a Google body this way: retryable, so it stays queued.
    t.server.receiptReply = () => ({ status: 400, body: { error: 'transaction_id is required' } });
    expect((await t.kit.purchase('pro_weekly')).status).toBe('queued');
    expect(t.kit.getState().status).toBe('active');

    t.deps.clock.now += 3 * DAY + 60_000;
    t.deps.foreground();
    await t.kit.idle();
    expect(t.kit.getState().status).toBe('inactive');
    expect(t.store.finished).toHaveLength(0);
  });
});

describe('store requests', () => {
  test('Play: stamped, trial offer first, the active plan replaced with proration; already-owned answered from restore', async () => {
    const t = setup('android');
    const weekly = playTxn('pro_weekly', { obfuscatedAccountIdAndroid: A, isAcknowledgedAndroid: true });
    t.server.grant(weekly, A);
    t.store.owned = [weekly];
    await t.kit.setAccount(A);
    await t.kit.idle();

    await t.kit.purchase('pro_yearly');
    const request = t.store.requests[0];
    expect(request).toEqual({
      type: 'subs',
      request: {
        google: {
          skus: ['pro_yearly'],
          obfuscatedAccountId: A,
          subscriptionOffers: [{ sku: 'pro_yearly', offerToken: 'pro_yearly-trial-token' }],
          purchaseToken: weekly.purchaseToken,
          subscriptionProductReplacementParams: { oldProductId: 'pro_weekly', replacementMode: 'with-time-proration' },
        },
      },
    });

    // expo-iap 4 reads the plan change as a numeric update-level mode (its default -1 is rejected by Play).
    const sent: unknown[] = [];
    const v4 = createExpoIapPort({ requestPurchase: async (r: unknown) => void sent.push(r) }, 4);
    const v5 = createExpoIapPort({ requestPurchase: async (r: unknown) => void sent.push(r) }, 5);
    await v4.requestPurchase(request);
    await v5.requestPurchase(request);
    const { subscriptionProductReplacementParams: _, ...legacy } = (request as { request: { google: RawRow } }).request.google;
    expect(sent).toEqual([{ type: 'subs', request: { google: { ...legacy, replacementMode: 1 } } }, request]);

    t.store.onRequest = async () => {
      throw Object.assign(new Error('owned'), { code: 'already-owned' });
    };
    expect(await t.kit.purchase('pro_weekly')).toMatchObject({ status: 'purchased', productId: 'pro_weekly' });
  });

  test('iOS: a consumable answered already-owned goes to the auto restore, one sheet; the held-pack path is Play only', async () => {
    const t = setup('ios');
    await t.kit.setAccount(A);
    await t.kit.idle();
    t.store.onRequest = async () => {
      throw Object.assign(new Error('owned'), { code: 'already-owned' });
    };
    expect(await t.kit.purchase('gems_100')).toEqual({ status: 'owned_elsewhere', productId: 'gems_100' });
    expect(t.store.requests).toHaveLength(1);
  });

  test('products: intro offers read from 4.x (discountsIOS) and 5.x rows; unavailable ones fall back, unbuyable', async () => {
    const t = setup('ios');
    t.store.products = [
      { id: 'pro_weekly', displayPrice: '$4.99', price: 4.99, currency: 'USD', subscriptionPeriodUnitIOS: 'week', subscriptionPeriodNumberIOS: '1', subscriptionInfoIOS: { subscriptionGroupId: 'g', introductoryOffer: null }, discountsIOS: [{ type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P1W', numberOfPeriods: 1 }] },
      { id: 'pro_yearly', displayPrice: '$39.99', price: 39.99, currency: 'USD', subscriptionGroupIdIOS: 'g', subscriptionOffers: [{ type: 'introductory', paymentMode: 'pay-up-front', period: { unit: 'month', value: 1 }, periodCount: 3, displayPrice: '$9.99' }] },
    ];
    t.store.isEligibleForIntroOfferIOS = async () => false;
    const result = await t.kit.getProducts();
    expect(result.source).toBe('store');
    expect(result.products).toEqual([
      expect.objectContaining({ id: 'pro_weekly', period: 'P1W', introOffer: { kind: 'trial', period: 'P1W' }, introEligible: false, fromStore: true }),
      expect.objectContaining({ id: 'pro_yearly', introOffer: { kind: 'discount', period: 'P3M', displayPrice: '$9.99' } }),
    ]);

    t.store.fetchProducts = async () => {
      throw Object.assign(new Error('offline'), { code: 'network-error' });
    };
    const offline = await t.kit.getProducts();
    expect(offline).toMatchObject({ source: 'fallback', error: 'store_unavailable', products: [{ id: 'pro_weekly', fromStore: false, introEligible: null }] });
  });
});

describe('Play through expo-iap 4.3.1 (openiap-google 2.2.1)', () => {
  function onExpoIap4() {
    const play = createFakeExpoIap4Android(storeProducts('android'));
    return { ...setup('android', { port: createExpoIapPort(play.module, 4) }), play };
  }
  const queue = async (t: ReturnType<typeof onExpoIap4>) =>
    JSON.parse((await t.deps.storage.getItem('expo-iap-kit.v1.queue')) ?? '[]') as { key: string; done?: string }[];

  test('a consume that resolves without consuming keeps the pack queued and is retried until Play stops listing it, 5 times a session', async () => {
    const t = onExpoIap4();
    await t.kit.setAccount(A);
    await t.kit.idle();

    t.play.consumeFails = 1;
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    await t.kit.idle();
    const [token] = t.play.consumeCalls;
    expect(t.play.owned.map((p) => p.purchaseToken)).toEqual([token]);
    expect(await queue(t)).toEqual([expect.objectContaining({ key: token, done: 'recorded' })]);

    t.deps.foreground();
    await t.kit.idle();
    expect(t.play.owned).toEqual([]);
    expect(await queue(t)).toEqual([]);
    expect(t.receipts()).toHaveLength(1); // consumed again, not sent again
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');

    // Play never lets go: one consume per flush, 5 in all, then none until a buy tap or the next launch.
    t.play.consumeFails = Infinity;
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    for (let i = 0; i < 8; i++) {
      t.deps.foreground();
      await t.kit.idle();
    }
    expect(t.play.consumeCalls).toHaveLength(3 + 5);
    expect(t.receipts()).toHaveLength(3);
  });

  test("a pack Play holds that the kit never saw: recorded and consumed on the next foreground, or on a buy tap, which then opens the sheet again; never owned_elsewhere", async () => {
    const t = onExpoIap4();
    await t.kit.setAccount(A);
    await t.kit.idle();
    const tokens = () => t.receipts().map((c) => c.body?.purchase_token);

    // Bought on another phone with this Play account: no listener fires here.
    const away = t.play.buyElsewhere('gems_100', { obfuscatedAccountIdAndroid: A });
    t.deps.foreground();
    await t.kit.idle();
    expect(tokens()).toEqual([away.purchaseToken]);
    expect(t.play.owned).toEqual([]);

    // One more, still held when the player taps buy: Play answers ITEM_ALREADY_OWNED.
    const held = t.play.buyElsewhere('gems_100', { obfuscatedAccountIdAndroid: A });
    expect(await t.kit.purchase('gems_100')).toMatchObject({ status: 'purchased', productId: 'gems_100' });
    expect(tokens()).toEqual([away.purchaseToken, held.purchaseToken, expect.any(String)]);
    expect(t.play.owned).toEqual([]);
    expect(t.purchases.map((p) => p.via)).toEqual(['queue', 'queue', 'purchase']);

    // RevenuRat away: the held pack is on its way (queued), and goes out on the next foreground.
    const later = t.play.buyElsewhere('gems_100');
    t.server.down = true;
    expect(await t.kit.purchase('gems_100')).toEqual({ status: 'queued', productId: 'gems_100' });
    await t.kit.idle();
    t.server.down = false;
    t.deps.foreground();
    await t.kit.idle();
    expect(tokens().at(-1)).toBe(later.purchaseToken);
    expect(t.play.owned).toEqual([]);
  });

  test("a consume counted on Play's empty answer for a failed query is consumed again once Play lists it (next foreground or a buy tap), never sent again", async () => {
    const t = onExpoIap4();
    await t.kit.setAccount(A);
    await t.kit.idle();
    const tokens = () => t.receipts().map((c) => c.body?.purchase_token);

    // The consume and the check right after it both fail (no BillingClient): the check reads [].
    t.play.consumeFails = 1;
    t.play.queryFails = 1;
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    await t.kit.idle();
    const first = t.play.consumeCalls[0];
    expect(t.play.owned.map((p) => p.purchaseToken)).toEqual([first]);

    // Play lists it again on the next foreground: consumed, not sent again.
    t.deps.foreground();
    await t.kit.idle();
    expect(t.play.owned).toEqual([]);
    expect(t.play.consumeCalls).toEqual([first, first]);
    expect(tokens()).toEqual([first]);
    expect(await queue(t)).toEqual([]);

    // Same on a buy tap: ITEM_ALREADY_OWNED, the held pack is consumed (not sent), the sheet opens again.
    t.play.consumeFails = 1;
    t.play.queryFails = 1;
    expect((await t.kit.purchase('gems_100')).status).toBe('purchased');
    await t.kit.idle();
    const second = t.play.consumeCalls.at(-1);
    expect(t.play.owned.map((p) => p.purchaseToken)).toEqual([second]);
    expect(await t.kit.purchase('gems_100')).toMatchObject({ status: 'purchased', productId: 'gems_100' });
    expect(t.play.owned).toEqual([]);
    expect(tokens()).toEqual([first, second, expect.any(String)]);
  });
});

describe('modes', () => {
  test('device-only: finished at once; a negative lowers a cached grant only after the store answered a product fetch', async () => {
    expect(() => createPurchases({ verification: 'none', products: PRODUCTS }, testDeps({ os: 'ios', store: null }))).toThrow();
    const products = PRODUCTS.filter((p) => p.type !== 'consumable');
    const store = createFakeStore('ios', storeProducts('ios'));
    let posted = 0;
    const deps = testDeps({ os: 'ios', store, fetch: async () => (posted++, new Response('{}')) });
    const kit = createPurchases({ verification: 'none', products }, deps);
    await kit.idle();

    expect((await kit.purchase('pro_weekly')).status).toBe('purchased');
    expect(store.finished).toHaveLength(1);
    expect(kit.getState()).toMatchObject({ status: 'active', source: 'store' });

    // Offline relaunch: StoreKit's stale copy shows nothing while products don't load.
    const stale = createFakeStore('ios', storeProducts('ios'));
    stale.fetchProducts = async () => {
      throw Object.assign(new Error('offline'), { code: 'network-error' });
    };
    const again = createPurchases({ verification: 'none', products }, testDeps({ os: 'ios', store: stale, storage: deps.storage }));
    await again.idle();
    expect(again.getState()).toMatchObject({ status: 'active', entitlements: { pro: { active: true } } });

    stale.fetchProducts = async (skus) => stale.products.filter((p) => skus.includes(String(p.id)));
    const relaunched = createPurchases({ verification: 'none', products }, testDeps({ os: 'ios', store: stale, storage: deps.storage }));
    await relaunched.idle();
    expect(relaunched.getState().status).toBe('inactive');
    expect(posted).toBe(0);
  });

  test('stub (enabled: false): never touches the store, still sells nothing, existing subscribers keep access from RevenuRat', async () => {
    const touched: string[] = [];
    const store = new Proxy({} as StorePort, { get: (_, name) => () => void touched.push(String(name)) });
    const deps = testDeps({ os: 'ios', store });
    const server = createFakeRevenuRat({ catalog: CATALOG, now: deps.now });
    server.grant(appleTxn('pro_yearly'), A);
    deps.fetch = server.fetch;
    const kit = createPurchases({ apiKey: 'pk_test', baseUrl: 'https://revenurat.test', products: PRODUCTS, enabled: false }, deps);

    await kit.setAccount(A);
    await kit.idle();
    expect(kit.getState()).toMatchObject({ status: 'active', source: 'revenurat' });
    expect(await kit.purchase('pro_weekly')).toMatchObject({ status: 'failed', error: 'store_unavailable' });
    expect(await kit.getProducts()).toMatchObject({ source: 'fallback', products: [{ id: 'pro_weekly', fromStore: false }] });
    expect(await kit.manageSubscriptions()).toBe(false);
    expect(touched).toEqual([]);
  });

  test('security: non-UUID accounts and secret keys are refused; ids are lower-cased, in the state and the store stamp', async () => {
    const store = createFakeStore('ios', storeProducts('ios'));
    const deps = testDeps({ os: 'ios', store });
    expect(() => createPurchases({ apiKey: 'sk_live', baseUrl: 'https://revenurat.test', products: PRODUCTS }, deps)).toThrow();
    const kit = createPurchases({ apiKey: 'pk_test', baseUrl: 'https://revenurat.test', products: PRODUCTS }, deps);
    expect(() => kit.setAccount('player-42')).toThrow('invalid_account');
    await kit.setAccount(A.toUpperCase());
    expect(kit.getState().accountId).toBe(A);
    await kit.purchase('pro_weekly');
    expect((store.requests[0] as { request: { apple: RawRow } }).request.apple.appAccountToken).toBe(A);
    await kit.setAccount(null);
    expect(await kit.purchase('pro_weekly')).toMatchObject({ status: 'failed', error: 'no_account' });
  });
});
