import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { ProductSubscription, Purchase } from 'expo-iap';
import {
  applyLocalExpiry,
  DEFAULT_GRACE_MS,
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
  /** Revoke without erasing `expiresAt`, so the record still shows when it ended. */
  expire: () => void;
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
      expire: () =>
        set((state) => ({
          isSubscribed: false,
          entitlement: { ...state.entitlement, status: 'not-entitled' },
        })),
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
        // v1 held only {isSubscribed, expiresAt}. A stored `false` becomes
        // `unknown`, never `not-entitled` — a stale negative must not outrank
        // the store on the next launch.
        return {
          ...row,
          entitlement: {
            status: row.isSubscribed ? 'entitled' : 'unknown',
            productId: null,
            expiresAt: row.expiresAt ?? null,
            willRenew: null,
            source: 'cache',
            checkedAt: null,
          },
        } as SubscriptionState;
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Apply the grace window: Apple keeps a subscription in
        // `currentEntitlements` through a 16-day billing retry, so `expiresAt`
        // alone is not a lapse.
        const lapsed = applyLocalExpiry(
          state.entitlement ?? EMPTY_ENTITLEMENT,
          Date.now(),
          DEFAULT_GRACE_MS
        );
        if (lapsed.status === 'not-entitled' && state.isSubscribed) {
          state.expire();
        }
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
