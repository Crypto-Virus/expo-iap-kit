import { memoryStorage, type Fetch, type PurchasesDeps, type RawRow, type StorePort } from '../core/ports';
import type { ProductType, StoragePort } from '../core/types';

/**
 * Test doubles for the kit's ports, shipped as `expo-iap-kit/testing` so an app
 * can drive its own purchase flow without a native module or a network.
 */

export const DAY = 24 * 60 * 60 * 1000;

let counter = 0;

/** A StoreKit 2 transaction as expo-iap hands it over. The fake JWS names its product for the fake server. */
export function appleTxn(productId: string, extra: RawRow = {}): RawRow {
  const id = String(extra.transactionId ?? `${2_000_000 + ++counter}`);
  return {
    id,
    transactionId: id,
    productId,
    purchaseToken: `jws.${productId}.${id}`,
    purchaseState: 'purchased',
    transactionDate: 1_700_000_000_000 + counter,
    environmentIOS: 'Sandbox',
    reasonIOS: 'purchase',
    originalTransactionIdentifierIOS: id,
    ...extra,
  };
}

/** A Play Billing purchase as expo-iap hands it over. */
export function playTxn(productId: string, extra: RawRow = {}): RawRow {
  const token = String(extra.purchaseToken ?? `play-token-${++counter}`);
  return {
    id: token,
    productId,
    purchaseToken: token,
    purchaseState: 'purchased',
    transactionDate: 1_700_000_000_000 + counter,
    isAcknowledgedAndroid: false,
    autoRenewingAndroid: true,
    ...extra,
  };
}

export interface FakeStore extends StorePort {
  products: RawRow[];
  /** `getAvailablePurchases` (iOS currentEntitlements / Play queryPurchases). */
  owned: RawRow[];
  /** iOS `Transaction.unfinished`, as expo-iap 5.x returns it (with the JWS). 4.x rows carry none: `purchaseToken` is the transaction id. */
  unfinished: RawRow[];
  finished: { row: RawRow; consumable: boolean }[];
  requests: unknown[];
  /** What the next `requestPurchase` does; default: settle the stamped transaction on the promise. */
  onRequest: (request: unknown) => Promise<RawRow[]>;
  emit(row: RawRow): void;
  emitError(error: unknown): void;
}

export function createFakeStore(os: 'ios' | 'android', products: RawRow[] = []): FakeStore {
  const updated = new Set<(row: RawRow) => void>();
  const errors = new Set<(e: unknown) => void>();
  const fake: FakeStore = {
    products,
    owned: [],
    unfinished: [],
    finished: [],
    requests: [],
    onRequest: async (request) => [purchaseFor(os, request)],
    emit: (row) => updated.forEach((fn) => fn(row)),
    emitError: (e) => errors.forEach((fn) => fn(e)),
    initConnection: async () => true,
    fetchProducts: async (skus) => fake.products.filter((p) => skus.includes(String(p.id))),
    requestPurchase: async (request) => {
      fake.requests.push(request);
      return fake.onRequest(request);
    },
    finishTransaction: async (row, consumable) => {
      fake.finished.push({ row, consumable });
      fake.unfinished = fake.unfinished.filter((u) => u.transactionId !== row.transactionId);
      // A Play consume that worked: queryPurchases stops listing it.
      if (os === 'android' && consumable) fake.owned = fake.owned.filter((o) => o.purchaseToken !== row.purchaseToken);
    },
    getAvailablePurchases: async () => fake.owned,
    getUnfinishedIOS: async () => fake.unfinished,
    syncIOS: async () => {},
    isEligibleForIntroOfferIOS: async () => true,
    onPurchaseUpdated: (fn) => {
      updated.add(fn);
      return () => void updated.delete(fn);
    },
    onPurchaseError: (fn) => {
      errors.add(fn);
      return () => void errors.delete(fn);
    },
  };
  return fake;
}

/** The transaction the store would hand back for a request, stamped as asked. */
export function purchaseFor(os: 'ios' | 'android', request: unknown): RawRow {
  const r = (request as { request: { apple?: RawRow; google?: RawRow } }).request;
  if (os === 'ios') return appleTxn(String(r.apple!.sku), r.apple!.appAccountToken ? { appAccountToken: r.apple!.appAccountToken } : {});
  const g = r.google!;
  return playTxn(String((g.skus as string[])[0]), g.obfuscatedAccountId ? { obfuscatedAccountIdAndroid: g.obfuscatedAccountId } : {});
}

export interface FakeRevenuRat {
  fetch: Fetch;
  calls: { method: string; path: string; body: Record<string, unknown> | null }[];
  /** No answer at all (network down). */
  down: boolean;
  /** Override the next receipt answers, e.g. `() => ({status: 503, body: {code: 'product_not_configured'}})`. */
  receiptReply: ((body: Record<string, unknown>) => { status: number; body: unknown } | undefined) | null;
  /** Who owns each purchase (fake proof → account). */
  owners: Map<string, string>;
  /** Record a purchase as another device or launch left it. */
  grant(row: RawRow, account: string): void;
}

/**
 * RevenuRat as the contract describes it: receipts record and answer the
 * account's entitlements (409 for another account's purchase), restore claims,
 * refreshes, refuses to move in auto mode and moves with a cooldown in explicit
 * mode, GET answers the account's entitlements.
 */
export function createFakeRevenuRat(opts: {
  catalog: Record<string, { type: ProductType; entitlement?: string }>;
  now: () => number;
  cooldownDays?: number;
}): FakeRevenuRat {
  const movedAt = new Map<string, number>();
  const products = new Map<string, string>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  function entitlementsOf(account: string) {
    const out: Record<string, unknown> = {};
    for (const [proof, owner] of server.owners) {
      const productId = products.get(proof)!;
      const p = opts.catalog[productId];
      if (owner !== account || !p || p.type === 'consumable') continue;
      out[p.entitlement ?? 'default'] = {
        active: true,
        expires_at: p.type === 'auto_renewable' ? new Date(opts.now() + 30 * DAY).toISOString() : null,
        product_id: productId,
        store: proof.startsWith('jws.') ? 'app_store' : 'play_store',
        environment: 'Sandbox',
        will_renew: p.type === 'auto_renewable' ? true : null,
        grace: false,
      };
    }
    return { entitled: Object.keys(out).length > 0, entitlements: out };
  }

  const server: FakeRevenuRat = {
    calls: [],
    down: false,
    receiptReply: null,
    owners: new Map(),
    grant(row, account) {
      products.set(String(row.purchaseToken), String(row.productId));
      server.owners.set(String(row.purchaseToken), account);
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      server.calls.push({ method: init.method ?? 'GET', path, body });
      if (server.down) throw new TypeError('Network request failed');
      if (!String((init.headers as Record<string, string>).Authorization).startsWith('Bearer pk_')) return json(401, { code: 'invalid_key' });

      if (path === '/v1/receipts') {
        const scripted = server.receiptReply?.(body!);
        if (scripted) return json(scripted.status, scripted.body);
        const account = String(body!.app_user_id);
        const proof = String(body!.signed_transaction ?? body!.purchase_token);
        const productId = proof.startsWith('jws.') ? proof.split('.')[1] : String(body!.product_id);
        products.set(proof, productId);
        const owner = server.owners.get(proof);
        if (owner && owner !== account) return json(409, { error: 'owned', code: 'owned_by_other_user' });
        server.owners.set(proof, account);
        const one = opts.catalog[productId]?.type !== 'auto_renewable';
        return json(200, { ...entitlementsOf(account), environment: 'Sandbox', ...(one && { purchase: { id: `ledger-${proof}`, product_id: productId } }) });
      }

      const match = path.match(/^\/v1\/subscribers\/([^/]+)(\/restore)?$/);
      if (!match) return json(404, { code: 'not_found' });
      const account = decodeURIComponent(match[1]);
      if (!match[2]) return json(200, entitlementsOf(account));

      const proofs = [
        ...((body!.signed_transactions as string[]) ?? []).map((proof) => ({ proof, productId: proof.split('.')[1] })),
        ...((body!.play_purchases as { product_id: string; purchase_token: string }[]) ?? []).map((p) => ({ proof: p.purchase_token, productId: p.product_id })),
      ];
      const results = proofs.map(({ proof, productId }) => {
        products.set(proof, productId);
        const owner = server.owners.get(proof);
        if (!owner) {
          server.owners.set(proof, account);
          return { product_id: productId, outcome: 'claimed' };
        }
        if (owner === account) return { product_id: productId, outcome: 'refreshed' };
        if (body!.mode !== 'explicit' || opts.catalog[productId]?.type === 'consumable') return { product_id: productId, outcome: 'owned_elsewhere' };
        const until = (movedAt.get(proof) ?? -Infinity) + (opts.cooldownDays ?? 30) * DAY;
        if (opts.now() < until) return { product_id: productId, outcome: 'cooldown', cooldown_until: new Date(until).toISOString() };
        server.owners.set(proof, account);
        movedAt.set(proof, opts.now());
        return { product_id: productId, outcome: 'transferred' };
      });
      return json(200, { ...entitlementsOf(account), results });
    },
  };
  return server;
}

export interface TestDeps extends PurchasesDeps {
  /** Simulate background → active. */
  foreground(): void;
  clock: { now: number };
}

export function testDeps(opts: { os: 'ios' | 'android'; store: StorePort | null; fetch?: Fetch; storage?: StoragePort; now?: number }): TestDeps {
  const foregrounds: (() => void)[] = [];
  const clock = { now: opts.now ?? 1_700_000_000_000 };
  return {
    store: opts.store,
    os: opts.os,
    storage: opts.storage ?? memoryStorage(),
    fetch: opts.fetch ?? (async () => new Response('{}', { status: 500 })),
    now: () => clock.now,
    // Retries and the 30 s settle wait run instantly.
    sleep: () => Promise.resolve(),
    onForeground: (fn) => void foregrounds.push(fn),
    openUrl: async () => true,
    packageName: 'app.example',
    logger: { warn: () => {} },
    foreground: () => foregrounds.forEach((fn) => fn()),
    clock,
  };
}
