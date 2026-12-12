# expo-iap-kit

In-app purchases for Expo apps on top of [expo-iap](https://github.com/hyochan/expo-iap) 4.x or 5.x,
verified by **RevenuRat** (our own backend, not RevenueCat). It implements the kit contract
(`docs/kit-contract.md` in the RevenuRat repo); where this README and the contract disagree, the contract wins.

- Store and server failures come back as typed results; only programmer errors throw.
- A charged purchase is never lost: it is queued on disk before it is sent and finished
  only after RevenuRat recorded it (or refused it for good). With wiped storage the store's unfinished
  transactions refill the queue at launch (on expo-iap 4.x through StoreKit's launch replay: its unfinished
  list carries no JWS).
- The core is headless: every impure thing is injected, so it runs in `bun test`.

## Install

```bash
npm install github:Crypto-Virus/expo-iap-kit#<sha>
npx expo install expo-iap @react-native-async-storage/async-storage expo-constants
```

Peers: `expo-iap >=4 <6`, `react`, `react-native`, AsyncStorage, `expo-constants`.

## Use

```ts
import { configure, getPurchases, usePurchaseState, useProducts } from 'expo-iap-kit';

// Once, at startup.
configure({
  apiKey: 'pk_…',                       // RevenuRat public key; secret keys are refused
  baseUrl: 'https://…',
  products: [
    { id: 'pro_monthly', type: 'auto_renewable', fallbackPrice: { displayPrice: '$4.99', price: 4.99, currency: 'USD' } },
    { id: 'pro_lifetime', type: 'non_consumable' },
    { id: 'gems_100', type: 'consumable' },
  ],
  analytics: (name, props) => track(name, props), // optional
});

// When you know who is signed in (a UUID; null on sign-out). The queue flushes and an auto restore runs.
await getPurchases().setAccount(user.id);
```

```tsx
function Paywall() {
  const { status, entitlements, ownedElsewhere } = usePurchaseState();
  const { products, loading, reload } = useProducts();

  async function buy(id: string) {
    const r = await getPurchases().purchase(id);
    switch (r.status) {
      case 'purchased': return close();
      case 'queued': return toast('Purchase received, confirming…'); // never "failed": the store charged
      case 'pending': return toast('Waiting for approval');            // Ask to Buy / Play pending
      case 'owned_elsewhere': return offerUseItHere();                  // restore({ mode: 'explicit' })
      case 'cancelled': return;
      case 'failed': return toast(r.error);                             // busy, no_account, store_unavailable, …
    }
  }
}
```

| Call | Notes |
|---|---|
| `setAccount(id \| null)` | Lower-cases; throws `invalid_account` for a non-UUID. A switch drops the old account's cache and ignores its late answers. |
| `getProducts()` | Never fails: `{ products, source: 'store' \| 'fallback' \| 'none', error? }`. `introEligible: null` means "couldn't tell". |
| `purchase(id, { offerId? })` | One at a time. iOS sends the account as `appAccountToken`; Play as `obfuscatedAccountId`, picks the offer token (yours, else trial, else discount, else base plan) and replaces an active plan with proration. |
| `restore({ mode })` | `auto` runs on its own; call `explicit` from a Restore button (it may ask for the Apple ID password once and transfers purchases owned by another account). |
| `getState()` / `onChange(fn)` | `status: 'unknown' \| 'active' \| 'inactive'`, `entitlements`, `source`, `ownedElsewhere`, `sandbox`. |
| `onPurchase(fn)` | Each transaction RevenuRat recorded, once, whatever delivered it (sheet, listener, queue). Never renewals. For UI only: value (gems) is credited by your server from RevenuRat's `purchase.completed` webhook, once per purchase id. `event.accountId` may not be the current account. |
| `manageSubscriptions()` | Opens the store's subscription page; the next foreground refreshes. |

Consumables are consumed (Play) or finished (iOS) only after RevenuRat answered 200: until then the store
keeps redelivering them and the on-disk queue keeps resending them, so a crash never loses a charge.

On Play a pack can't be bought again until it is consumed, and RevenuRat never consumes (it only acknowledges):
- A consume counts only once Play's purchase list, read right after it, no longer shows the purchase (expo-iap 4.x
  resolves a consume that failed); a read that fails counts as still listed. Until then the entry stays queued as
  recorded (never sent again) and each flush consumes it again. After 5 consumes that didn't take this session it
  waits for a buy tap of that product or the next launch.
- expo-iap 4.3.1 (openiap-google 2.2.1) answers that read with an empty list when Play didn't answer, so a consume
  counted on an empty list can be wrong: if Play lists that purchase again this session (an Android foreground or a
  buy tap of that product), it goes back in the queue as recorded and is consumed again, not sent again. After a
  relaunch it goes out once more like any pack Play still holds (`onPurchase` fires once per purchase; credit once
  per purchase id).
- Every Android foreground outside a purchase reads Play's own purchases, as the launch does: a pack bought on
  another phone or delivered while the app was away is recorded and consumed then. The queue is flushed even when
  Play doesn't answer.
- On Android, buying a consumable Play still holds (`ITEM_ALREADY_OWNED`) never answers `owned_elsewhere`: the held
  pack goes through the queue (recorded, then consumed; one this session already recorded is only consumed), then
  the sheet opens once more. While that pack isn't through the result is `queued` if RevenuRat didn't answer for it
  (that earlier charge is on its way), `pending` if it is pending (Play, or RevenuRat's 202), `failed` with
  `server_refused` if RevenuRat refused it, and `failed` with `store_unavailable` and `storeCode: 'already-owned'`
  if Play still holds it or didn't answer (try again). No new statuses. On iOS already-owned goes to the auto
  restore as for any product (`purchased` if it now grants for this account, else `owned_elsewhere`).

## Modes

- **RevenuRat** (default): needs `apiKey` (`pk_…`) and `baseUrl`. Requests have a 10 s timeout. Entitlements come
  from RevenuRat, cached per account and trusted offline until `expiresAt` + 3 days.
- **Device-only** (`verification: 'none'`): no server. The store's own receipts decide; `entitlements` in each
  product config names what it unlocks (default `['default']`). No consumables.
- **Stub** (`enabled: false`, Expo Go, or no native module): never loads `expo-iap`. Products show fallback prices,
  purchases fail with `store_unavailable`, and in RevenuRat mode existing subscribers keep access.

## Headless and tests

`expo-iap-kit/headless` exports `createPurchases(config, deps)` and `createExpoIapPort(mod, major)` with no React or
React Native import. `expo-iap-kit/testing` has a fake store and a fake RevenuRat:

```ts
import { createPurchases } from 'expo-iap-kit/headless';
import { createFakeStore, createFakeRevenuRat, testDeps } from 'expo-iap-kit/testing';
```

```bash
nice -n 10 bun --no-env-file test   # the contract's conformance scenarios
npx tsc --noEmit
```

## Analytics

`iap_products_loaded`, `iap_purchase_started`, `iap_purchase_cancelled`, `iap_purchase_pending`,
`iap_purchase_completed`, `iap_purchase_queued`, `iap_purchase_refused`, `iap_purchase_failed`, `iap_restore`,
`iap_owned_elsewhere`, `iap_entitlement_changed`. Props are flat and never carry the account id, a token, a JWS or a
transaction id.

Upgrading from 0.x: see [MIGRATION.md](MIGRATION.md).
