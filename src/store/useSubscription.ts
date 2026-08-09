import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { ProductSubscription, Purchase } from 'expo-iap';
import {
  applyLocalExpiry,
  entitlementFromRecord,
  EMPTY_ENTITLEMENT,
} from '../core/entitlement';
import type { Entitlement, ProductsResult } from '../core/types';

export const SUBSCRIPTION_STORAGE_KEY = 'expo-iap-kit-subscription';

export interface SubscriptionState {
  isSubscribed: boolean;
  expiresAt: number | null;
  loading: boolean;
  products: ProductSubscription[];
  /** Shipped prices to render when the store cannot answer. Never merged into
   *  `products`, so a `products.length` CTA gate keeps meaning "store answered". */
  fallbackProducts: ProductSubscription[];
  productsSource: ProductsResult['source'];
  /** True when the last store call could not be answered. Distinguishes an
   *  offline device from a genuine "not subscribed". */
  storeUnavailable: boolean;
  currentPurchase: Purchase | null;
  isEligibleForIntro: boolean | null;
  entitlement: Entitlement;
  setSubscribed: (subscribed: boolean, expiresAt?: number | null) => void;
  setEntitlement: (entitlement: Entitlement) => void;
  setLoading: (loading: boolean) => void;
  setProducts: (products: ProductSubscription[]) => void;
  setProductsResult: (result: ProductsResult) => void;
  setStoreUnavailable: (unavailable: boolean) => void;
  setCurrentPurchase: (purchase: Purchase | null) => void;
  setEligibleForIntro: (eligible: boolean | null) => void;
  reset: () => void;
}

export const useSubscription = create<SubscriptionState>()(
  persist(
    (set) => ({
      isSubscribed: false,
      expiresAt: null,
      loading: false,
      products: [],
      fallbackProducts: [],
      productsSource: 'none',
      storeUnavailable: false,
      currentPurchase: null,
      isEligibleForIntro: null,
      entitlement: EMPTY_ENTITLEMENT,
      setSubscribed: (subscribed, expiresAt = null) =>
        set({ isSubscribed: subscribed, expiresAt }),
      setEntitlement: (entitlement) =>
        set({
          entitlement,
          isSubscribed: entitlement.status === 'entitled',
          expiresAt: entitlement.expiresAt,
        }),
      setLoading: (loading) => set({ loading }),
      setProducts: (products) => set({ products }),
      setProductsResult: (result) =>
        set((state) => ({
          // Keep the last store answer rather than blanking the paywall when a
          // later fetch fails.
          products:
            result.source === 'store'
              ? (result.products as unknown as ProductSubscription[])
              : state.products,
          fallbackProducts:
            result.fallbackProducts as unknown as ProductSubscription[],
          productsSource: result.source,
        })),
      setStoreUnavailable: (storeUnavailable) => set({ storeUnavailable }),
      setCurrentPurchase: (purchase) => set({ currentPurchase: purchase }),
      setEligibleForIntro: (eligible) => set({ isEligibleForIntro: eligible }),
      reset: () =>
        set({
          isSubscribed: false,
          expiresAt: null,
          loading: false,
          currentPurchase: null,
          isEligibleForIntro: null,
          entitlement: EMPTY_ENTITLEMENT,
          storeUnavailable: false,
        }),
    }),
    {
      name: SUBSCRIPTION_STORAGE_KEY,
      storage: createJSONStorage(() => AsyncStorage),
      version: 2,
      partialize: (state) => ({
        isSubscribed: state.isSubscribed,
        expiresAt: state.expiresAt,
        entitlement: state.entitlement,
      }),
      migrate: (persisted, from) => {
        const row = (persisted ?? {}) as Partial<SubscriptionState>;
        if (from >= 2) return row as SubscriptionState;
        // v1 held only {isSubscribed, expiresAt} — the same shape
        // `entitlementFromRecord` decodes, down to mapping a stored `false` to
        // `unknown` so a stale negative cannot outrank the store.
        return {
          ...row,
          entitlement: entitlementFromRecord(row) ?? EMPTY_ENTITLEMENT,
        } as SubscriptionState;
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Apply the grace window: Apple keeps a subscription in
        // `currentEntitlements` through a 16-day billing retry, so `expiresAt`
        // alone is not a lapse.
        const current = state.entitlement ?? EMPTY_ENTITLEMENT;
        const lapsed = applyLocalExpiry(current, Date.now());
        if (lapsed !== current) state.setEntitlement(lapsed);
      },
    }
  )
);

/** Helper to get product by ID */
export function getProductById(
  products: ProductSubscription[],
  productId: string
): ProductSubscription | null {
  return products.find((p) => p.id === productId) || null;
}
