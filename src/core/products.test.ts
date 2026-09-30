import { describe, expect, test } from 'bun:test';
import { runFetchProducts, type ProductsDeps } from './products';
import { silentLogger } from './ports';
import type { RawProduct } from './types';
import { createFakeIapPort, storeError, type FakeIapPort } from '../testing/fakes';

const MONTHLY = 'pro.monthly';
const YEARLY = 'pro.yearly';

const product = (id: string, fields: Record<string, unknown> = {}): RawProduct => ({
  id,
  ...fields,
});

/** Mirrors what `createIapCore` hands the module: `subs` and `mergeFallbacks:false`. */
function deps(
  iap: FakeIapPort,
  overrides: Partial<ProductsDeps> = {}
): ProductsDeps {
  return {
    iap,
    logger: silentLogger,
    productIds: [MONTHLY, YEARLY],
    productType: 'subs',
    fallbackProducts: [],
    mergeFallbacks: false,
    ...overrides,
  };
}

/** The recorded `fetchProducts` payload, typed for assertions. */
function fetchArgs(iap: FakeIapPort): { skus: string[]; type?: string }[] {
  return (iap.args.fetchProducts ?? []) as { skus: string[]; type?: string }[];
}

describe('runFetchProducts — the store answered', () => {
  test('sets source "store" and returns the store rows UNMERGED by default', async () => {
    // Catches an unconditional merge: with `mergeFallbacks` off, a paywall that
    // renders `products` must show only rows the store actually priced. A leaked
    // fallback row is a fake price on a live paywall.
    const iap = createFakeIapPort({
      products: [product(MONTHLY, { displayPrice: '$4.99' })],
    });

    const result = await runFetchProducts(
      deps(iap, {
        fallbackProducts: [
          product(MONTHLY, { displayPrice: '$9.99' }),
          product(YEARLY, { displayPrice: '$49.99' }),
        ],
      })
    );

    expect(result.source).toBe('store');
    expect(result.products).toEqual([product(MONTHLY, { displayPrice: '$4.99' })]);
    expect(result.products).toHaveLength(1);
    expect(result.products.map((p) => p.id)).not.toContain(YEARLY);
    expect(result.error).toBeUndefined();
    // The fallback table still travels alongside, for a consumer that wants it.
    expect(result.fallbackProducts.map((p) => p.id)).toEqual([MONTHLY, YEARLY]);
  });
});

describe('runFetchProducts — the store could not answer', () => {
  test('a rejected fetch resolves to [] / "fallback" / the store code and message', async () => {
    const iap = createFakeIapPort({
      products: storeError('network-error', 'Network request failed'),
    });
    const fallbackProducts = [product(MONTHLY, { displayPrice: '$9.99' })];

    // Must not throw: a rejection here blanks the paywall instead of pricing it.
    const result = await runFetchProducts(deps(iap, { fallbackProducts }));

    expect(result.products).toEqual([]);
    expect(result.source).toBe('fallback');
    expect(result.fallbackProducts).toEqual(fallbackProducts);
    expect(result.error).toEqual({
      code: 'network-error',
      message: 'Network request failed',
    });
  });

  test('a rejected fetch never rejects the returned promise', async () => {
    const iap = createFakeIapPort({ products: storeError('service-error') });
    await expect(
      runFetchProducts(deps(iap, { fallbackProducts: [product(MONTHLY)] }))
    ).resolves.toMatchObject({ source: 'fallback' });
  });

  test('an EMPTY store array is a failure, not a store answer', async () => {
    // The store resolving `[]` is the silent version of the same outage: a
    // paywall with no prices. Reporting source "store" here ships a blank sheet.
    const iap = createFakeIapPort({ products: [] });
    const fallbackProducts = [
      product(MONTHLY, { displayPrice: '$9.99' }),
      product(YEARLY, { displayPrice: '$49.99' }),
    ];

    const result = await runFetchProducts(deps(iap, { fallbackProducts }));

    expect(result.source).toBe('fallback');
    expect(result.products).toEqual([]);
    expect(result.fallbackProducts).toEqual(fallbackProducts);
    // Nothing rejected, so there is no store error to report.
    expect(result.error).toBeUndefined();
  });

  test('with no fallbackProducts configured, a rejection yields source "none"', async () => {
    const iap = createFakeIapPort({
      products: storeError('billing-unavailable', 'Billing unavailable'),
    });

    const result = await runFetchProducts(deps(iap, { fallbackProducts: [] }));

    expect(result.source).toBe('none');
    expect(result.products).toEqual([]);
    expect(result.fallbackProducts).toEqual([]);
    expect(result.error).toEqual({
      code: 'billing-unavailable',
      message: 'Billing unavailable',
    });
  });

  test('with no fallbackProducts configured, an empty store array yields source "none"', async () => {
    const iap = createFakeIapPort({ products: [] });

    const result = await runFetchProducts(deps(iap, { fallbackProducts: [] }));

    expect(result.source).toBe('none');
    expect(result.products).toEqual([]);
  });
});

describe('runFetchProducts — no product ids', () => {
  test('short-circuits without touching the store', async () => {
    const iap = createFakeIapPort({ products: [product(MONTHLY)] });

    const result = await runFetchProducts(
      deps(iap, { productIds: [], fallbackProducts: [product(MONTHLY)] })
    );

    expect(iap.calls.fetchProducts ?? 0).toBe(0);
    expect(result.products).toEqual([]);
    expect(result.source).toBe('fallback');
    // No call was made, so there is no store failure to attribute.
    expect(result.error).toBeUndefined();
  });

  test('short-circuits to "none" when there is nothing to fall back on', async () => {
    const iap = createFakeIapPort();

    const result = await runFetchProducts(
      deps(iap, { productIds: [], fallbackProducts: [] })
    );

    expect(iap.calls.fetchProducts ?? 0).toBe(0);
    expect(result.source).toBe('none');
    expect(result.products).toEqual([]);
  });
});

describe('runFetchProducts — mergeFallbacks: true', () => {
  test('merges by id with store fields winning, and keeps fallback-only ids', async () => {
    const iap = createFakeIapPort({
      products: [product(MONTHLY, { displayPrice: '$4.99', currency: 'USD' })],
    });

    const result = await runFetchProducts(
      deps(iap, {
        mergeFallbacks: true,
        fallbackProducts: [
          product(MONTHLY, { displayPrice: '$9.99', title: 'Pro Monthly' }),
          product(YEARLY, { displayPrice: '$49.99', title: 'Pro Yearly' }),
        ],
      })
    );

    expect(result.source).toBe('store');
    // Merged by id, not concatenated — a duplicate row renders the plan twice.
    expect(result.products).toHaveLength(2);

    const byId = new Map(result.products.map((p) => [p.id, p]));
    const monthly = byId.get(MONTHLY);
    expect(monthly).toBeDefined();
    // The store's live price wins over the hardcoded one...
    expect(monthly?.displayPrice).toBe('$4.99');
    expect(monthly?.currency).toBe('USD');
    // ...while fields only the fallback carries survive the merge.
    expect(monthly?.title).toBe('Pro Monthly');

    // The store never priced the yearly plan; the fallback row is retained.
    expect(byId.get(YEARLY)).toEqual(
      product(YEARLY, { displayPrice: '$49.99', title: 'Pro Yearly' })
    );
  });
});

describe('runFetchProducts — what reaches the store', () => {
  test('forwards productType "subs"', async () => {
    const iap = createFakeIapPort({ products: [product(MONTHLY)] });

    await runFetchProducts(deps(iap, { productType: 'subs' }));

    expect(iap.calls.fetchProducts).toBe(1);
    expect(fetchArgs(iap)[0]?.type).toBe('subs');
  });

  test('forwards productType "in-app" when configured', async () => {
    // A one-time unlock asked for as `subs` comes back empty from both stores.
    const iap = createFakeIapPort({ products: [product(MONTHLY)] });

    await runFetchProducts(deps(iap, { productType: 'in-app' }));

    expect(fetchArgs(iap)[0]?.type).toBe('in-app');
  });

  test('forwards the configured skus verbatim', async () => {
    const iap = createFakeIapPort({ products: [product(MONTHLY)] });
    const productIds = [YEARLY, MONTHLY, 'pro.lifetime'];

    await runFetchProducts(deps(iap, { productIds }));

    expect(fetchArgs(iap)[0]?.skus).toEqual(productIds);
  });

  test('forwards the skus even when the store rejects', async () => {
    const iap = createFakeIapPort({ products: storeError('service-error') });

    await runFetchProducts(deps(iap, { productIds: [MONTHLY] }));

    expect(fetchArgs(iap)[0]).toEqual({ skus: [MONTHLY], type: 'subs' });
  });
});

describe('runFetchProducts — one-time purchases', () => {
  const LIFETIME = 'pro.lifetime';

  /** Answer each fetch with the rows for the product type it asked for. */
  function answerByType(iap: FakeIapPort, subs: RawProduct[], inApp: RawProduct[] | Error): void {
    iap.script.products = () => {
      const { type } = fetchArgs(iap).at(-1)!;
      if (type !== 'in-app') return Promise.resolve(subs);
      return inApp instanceof Error ? Promise.reject(inApp) : Promise.resolve(inApp);
    };
  }

  test('fetches them as in-app beside the subscriptions and returns both', async () => {
    const iap = createFakeIapPort();
    answerByType(iap, [product(MONTHLY), product(YEARLY)], [product(LIFETIME)]);

    const result = await runFetchProducts(deps(iap, { nonConsumableIds: [LIFETIME] }));

    expect(fetchArgs(iap)).toEqual([
      { skus: [MONTHLY, YEARLY], type: 'subs' },
      { skus: [LIFETIME], type: 'in-app' },
    ]);
    expect(result.source).toBe('store');
    expect(result.products.map((p) => p.id)).toEqual([MONTHLY, YEARLY, LIFETIME]);
    expect(result.error).toBeUndefined();
  });

  test('a failed one-time fetch still sells the subscriptions, and reports the failure', async () => {
    const iap = createFakeIapPort();
    answerByType(iap, [product(MONTHLY)], storeError('network-error'));

    const result = await runFetchProducts(deps(iap, { nonConsumableIds: [LIFETIME] }));

    expect(result.source).toBe('store');
    expect(result.products.map((p) => p.id)).toEqual([MONTHLY]);
    expect(result.error?.code).toBe('network-error');
  });
});
