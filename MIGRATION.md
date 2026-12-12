# Migrating from 0.x to 1.0

## Breaking changes

- `expo-iap` `>=4 <6` (0.x: `>=3.4 <5`). `zustand` is no longer used.
- One instance instead of a provider: `configure()` and `getPurchases()` replace `IAPKitProvider`, `useIAPSetup`,
  `useIAPContext` and `createIapCore`; `usePurchaseState()` replaces `useSubscription`.
- The kit talks to RevenuRat itself: it sends every transaction, queues it on disk until RevenuRat answers, finishes it
  only then, restores, and stamps the account into each purchase (iOS `appAccountToken`, Play `obfuscatedAccountId`).
- `purchase()` resolves a result (`purchased | queued | pending | cancelled | owned_elsewhere | failed`) instead of throwing.
- Products are the kit's `Product` (`displayPrice`, `price`, `currency`, `period`, `introOffer`, `introEligible`), not expo-iap's.
- The other 0.x exports are gone (`getProductById`, `extractFreeTrial`, `getTrialText`, `isEntitled`, `classifyStoreError`,
  `loadExpoIapPort`, the loggers, …). The pricing helpers and `isExpoGo` stay; `createExpoIapPort` now takes `(mod, major)`.

## Steps

1. Upgrade `expo-iap` to 4.x or 5.x (from 3.x this needs a new native build) and pin a 1.0 commit of the kit.
2. Replace the provider with `configure({ apiKey, baseUrl, products })` once at startup. Call `setAccount(userId)` on
   sign-in and `setAccount(null)` on sign-out; the id is the app's account UUID.
3. List every product in `products` with its `type` (lifetime: `non_consumable`, gems: `consumable`). Remove any direct
   expo-iap purchase, listener or `finishTransaction` call.
4. Delete the app's own purchase plumbing: receipt client, retry queue, restore, entitlement cache, `deferFinish`,
   wrappers that inject `appAccountToken`, and manage-subscription links (use `manageSubscriptions()`).
5. Paywall: `useProducts()`; `products.find((p) => p.id === id)` for `getProductById`; `product.introOffer` and
   `product.introEligible` for the trial helpers. Switch on the `purchase()` result, and turn `owned_elsewhere` (and any old
   409 handling) into one "Use it here" button that calls `restore({ mode: 'explicit' })`.
6. Server: if the app posted receipts to its own server, the server must learn purchases from RevenuRat's webhooks before
   the app ships 1.0. It credits consumables from `purchase.completed`, once per purchase id (the client never does). If it owns
   Pro, the app keeps reading Pro from it (not `state.entitlements`) and refreshes it after a purchase, a restore and `onPurchase`.
7. Kill switch: `enabled: false`. An app without a server: `verification: 'none'`, each product's `entitlements`, no `apiKey`.
