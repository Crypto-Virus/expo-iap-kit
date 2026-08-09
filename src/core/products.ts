import { attempt } from './errors';
import type { IapPort, LoggerPort } from './ports';
import type { ProductsResult, RawProduct } from './types';

export interface ProductsDeps {
  iap: IapPort;
  logger: LoggerPort;
  productIds: string[];
  productType: 'subs' | 'in-app';
  fallbackProducts: RawProduct[];
  /** Off by default: consumers that gate their CTA on `products.length` must not
   *  be told the store answered when it did not. Read `source` instead. */
  mergeFallbacks: boolean;
}

/** The result when the store did not answer. One place decides whether a
 *  fallback table counts as an answer, because three call sites ask. */
export function fallbackResult(
  fallbackProducts: RawProduct[],
  error?: { code?: string; message?: string }
): ProductsResult {
  return {
    products: [],
    fallbackProducts,
    source: fallbackProducts.length > 0 ? 'fallback' : 'none',
    error,
  };
}

function idOf(product: RawProduct): string | null {
  const id = product.id ?? product.productId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function merge(store: RawProduct[], fallback: RawProduct[]): RawProduct[] {
  if (fallback.length === 0) return store;
  const byId = new Map<string, RawProduct>();
  for (const product of fallback) {
    const id = idOf(product);
    if (id !== null) byId.set(id, product);
  }
  for (const product of store) {
    const id = idOf(product);
    if (id === null) continue;
    const base = byId.get(id);
    byId.set(id, base ? { ...base, ...product } : product);
  }
  return Array.from(byId.values());
}

/**
 * Fetch products, never reject. A paywall with fallback prices still converts;
 * a blank one never does — so a store failure returns the fallback table and
 * says so in `source` rather than throwing at the screen.
 */
export async function runFetchProducts(
  deps: ProductsDeps
): Promise<ProductsResult> {
  if (deps.productIds.length === 0) return fallbackResult(deps.fallbackProducts);

  const answer = await attempt(() =>
    deps.iap.fetchProducts({ skus: deps.productIds, type: deps.productType })
  );

  if (!answer.ok || answer.value.length === 0) {
    if (!answer.ok) {
      deps.logger.warn(
        `[iap] product fetch failed: ${answer.message ?? answer.code ?? 'unknown'}`
      );
    }
    return fallbackResult(
      deps.fallbackProducts,
      answer.ok ? undefined : { code: answer.code, message: answer.message }
    );
  }

  return {
    products: deps.mergeFallbacks
      ? merge(answer.value, deps.fallbackProducts)
      : answer.value,
    fallbackProducts: deps.fallbackProducts,
    source: 'store',
  };
}
