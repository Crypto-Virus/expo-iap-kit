# Migrating to expo-iap-kit 1.0

1.0 replaces the 0.x API. Each app keeps working on its pinned SHA until it moves; old builds keep
talking to RevenuRat's existing routes, so there is no flag day.

## What changed for everyone

- **expo-iap 4.x or 5.x** (`>=4 <6`). The kit reads expo-iap's major version and adapts (Play plan changes differ).
- **One setup call.** `configure({ apiKey, baseUrl, products })` once at startup, then `setAccount(userId)` whenever
  the signed-in user changes (a UUID; `null` on sign-out). No provider, no zustand store.
- **The kit talks to RevenuRat itself.** It sends every transaction (`POST /v1/receipts`), restores
  (`POST /v1/subscribers/:id/restore`) and reads entitlements (`GET /v1/subscribers/:id`) with your `pk_` key.
  Delete the app's own receipt client, its retry/queue code and any `deferFinish` wiring: the kit finishes a
  transaction only after RevenuRat recorded it, and queues it on disk until then.
- **The account goes into the store for you:** iOS `appAccountToken`, Play `obfuscatedAccountId`. Drop any
  port wrappers that inject it.
- **Lifetime and consumables are first-class:** declare them in `products` (`non_consumable`, `consumable`);
  no side path through expo-iap. Grant consumables from `onPurchase`, which fires once per recorded transaction.
- **Results, not exceptions:** `purchase()` resolves `purchased | queued | pending | cancelled | owned_elsewhere | failed`.
  Show `queued` as "purchase received, confirming", never as a failure.
- **Removed:** `IAPKitProvider`, `useIAPContext`, `useSubscription`, `createIapCore`, `isEntitled`, `getProductById`,
  `extractFreeTrial`, `getTrialText`, `classifyStoreError`, `consoleLogger`, the `Iap*`/`Raw*` port types.
  Use `usePurchaseState()`, `useProducts()` (or `getPurchases().getState()` / `.getProducts()`), `products.find(...)`
  and `product.introOffer` / `product.introEligible`. The pricing helpers (`calculateWeeklyPrice`, `extractPrice`, …) stay.
- Products are the kit's own `Product` type (`displayPrice`, `price`, `currency`, `period`, `introOffer`), not expo-iap's.

## hxh

1. Upgrade `expo-iap` from 3.4.9 to 4.x or 5.x first (new native build).
2. Replace `IAPKitProvider` / `useIAPContext` in `hooks/usePremiumPurchase.tsx` with `configure(...)` plus
   `setAccount(profile.id)`; delete `submitReceipt`, `deferFinish` and the pending-lifetime bookkeeping.
3. Add the lifetime product to `products` as `non_consumable` and drop the direct expo-iap lifetime path.
4. `PremiumUpgradeSheet.tsx`: `useSubscription`/`getProductById`/`extractFreeTrial` → `usePurchaseState`,
   `useProducts`, `product.introOffer`. Gate Premium on `state.entitlements.premium?.active` (use your RevenuRat entitlement name).

## pushup-warrior (and rpg)

1. Delete `lib/iap/revenuerat.ts`, `receipts.ts`, `restore.ts`, `cache.ts`, `bind.ts` and the `store.ts` port wrapper:
   transport, queue, cache, restore and the `appAccountToken` injection are in the kit.
2. `configure({ apiKey, baseUrl, products })` and `setAccount(users.id)`; map `PurchasesApi` calls onto
   `purchase()` / `restore({ mode })` / `getState()`. `owned_elsewhere` + explicit restore replaces the 409 handling.
3. The kill switch is `enabled: false` (it never loads expo-iap); `products.ts` reads `product.introOffer`
   instead of `IntroPeriod`/`TrialUnit`.

## handpiece

1. `configure({ verification: 'none', products: [...] })` with each product's `entitlements`; no `apiKey`, no account
   needed. Lifetime is `non_consumable`.
2. Delete the adapter fixes in `lib/purchases.ts` (`renewalInfoIOS.willAutoRenew`, Play offer-token order,
   lifetime as in-app, "negative only after products answered", intro eligibility, `manageSubscriptions`): the kit does all of them.
3. `manageSubscriptions()` replaces the `showManageSubscriptionsIOS` / `deepLinkToSubscriptions` calls.

## Speed67

1. Move `expo-iap` to 4.x or 5.x as you like (4.3.1 works).
2. In `app/_layout.tsx` replace `IAPKitProvider` with `configure(...)`, and call `setAccount(users.id)` after sign-in
   (SuperTokens ids are UUIDs). `proAppAccountToken()` goes away.
3. `useProSubscription`, `useItemAccess`, `lib/economy/{access,runtime}.ts`: read Pro from `usePurchaseState()` /
   `getPurchases().getState()` instead of `useSubscription`; `premium.tsx` uses `useProducts()` and `product.introOffer`
   instead of `getProductById`/`getTrialText`.
4. Pro is recorded by RevenuRat, not by `onProPurchase` posting the JWS to the Speed67 server, so the server must
   learn Pro from RevenuRat before this ships. Pro on Android becomes possible (Play offer tokens are handled).
5. Gems are `consumable` products granted in `onPurchase` (RevenuRat has recorded them by then).
