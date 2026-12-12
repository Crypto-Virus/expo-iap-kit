import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getPurchases } from './configure';
import type { ProductsResult, State } from './core/types';

/** The entitlement state; re-renders only when it changed. */
export function usePurchaseState(): State {
  const kit = getPurchases();
  return useSyncExternalStore(kit.onChange, kit.getState);
}

/** Products fetched on mount; `reload()` asks the store again (offers change and are used up elsewhere). */
export function useProducts(): ProductsResult & { loading: boolean; reload(): Promise<void> } {
  const [result, setResult] = useState<ProductsResult | null>(null);
  const reload = useCallback(async () => setResult(await getPurchases().getProducts()), []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return {
    products: result?.products ?? [],
    source: result?.source ?? 'none',
    ...(result?.error && { error: result.error }),
    loading: result === null,
    reload,
  };
}
