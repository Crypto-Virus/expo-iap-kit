# expo-iap-kit

In-app purchases for Expo apps: [expo-iap](https://github.com/hyochan/expo-iap) on the device, **RevenuRat** (our own
purchase backend, not RevenueCat) as the record. Behaviour is the
[kit contract](https://github.com/Crypto-Virus/revenuerat/blob/main/docs/kit-contract.md), which wins over this README.

## Install

```bash
npm install github:Crypto-Virus/expo-iap-kit#<commit>   # always pin a commit
npx expo install expo-iap @react-native-async-storage/async-storage expo-constants   # expo-iap 4.x or 5.x, dev build
```

## Setup

```ts
import { configure, getPurchases } from 'expo-iap-kit';

// Once, at startup, before any screen uses the kit. A second call throws.
configure({
  apiKey: 'pk_…', // RevenuRat public key; an sk_ key throws
  baseUrl: 'https://…',
  products: [
    { id: 'pro_monthly', type: 'auto_renewable', fallbackPrice: { displayPrice: '$4.99', price: 4.99, currency: 'USD' } },
    { id: 'pro_lifetime', type: 'non_consumable' },
    { id: 'gems_100', type: 'consumable' },
  ],
  analytics: (name, props) => track(name, props), // optional; the contract's iap_* events
});

// The signed-in account's UUID (the id your server and RevenuRat know); null on sign-out.
await getPurchases().setAccount(user.id);
```

## Use

```tsx
import { getPurchases, useProducts, usePurchaseState } from 'expo-iap-kit';

function Paywall() {
  const { products, loading } = useProducts();       // also source, error, reload()
  const { status, ownedElsewhere } = usePurchaseState();

  async function buy(id: string) {
    const r = await getPurchases().purchase(id);
    switch (r.status) {
      case 'purchased': return close();
      case 'queued': return toast('Purchase received, confirming…'); // charged, not yet confirmed
      case 'pending': return toast('Waiting for approval');          // Ask to Buy, Play pending
      case 'owned_elsewhere': return showUseItHere();                // another account owns it
      case 'cancelled': return;
      case 'failed': return showError(r.error);                       // busy, no_account, store_unavailable, …
    }
  }
}
```

- **State**: `status` is `unknown | active | inactive`; `entitlements[name].active` per entitlement. Outside React:
  `getPurchases().getState()` and `onChange(fn)`.
- **Restore**: the Restore button and "Use it here" (while `ownedElsewhere` is non-empty) call
  `restore({ mode: 'explicit' })`. For an item with outcome `cooldown`, show its `cooldownUntil`.
- **`onPurchase(fn)`**: each purchase RevenuRat recorded, once, however it arrived (sheet, Ask to Buy approval, relaunch). Never renewals.
- **`manageSubscriptions()`** opens the store's subscription page.

## Rules

- Call `setAccount` before selling: without it `purchase()` fails `no_account`. A non-UUID throws.
- `queued` means the store charged and RevenuRat hasn't confirmed yet. Say so; never show it as a failure.
- Call `restore({ mode: 'explicit' })` only from a tap: it may ask for the Apple ID password and moves purchases away from
  another account. The kit runs `auto` restores itself.
- Credit consumables on your server from RevenuRat's `purchase.completed` webhook, once per purchase id, then
  `markDelivered` ([revenurat-backend-kit](https://github.com/Crypto-Virus/revenurat-backend-kit)). `onPurchase` is UI only.
- If your server owns Pro, read Pro from it, not from `state.entitlements` (whose names are RevenuRat's: a product without
  a RevenuRat `products` row grants `default`), and refresh it after a purchase, a restore and `onPurchase`.
- The kit owns the expo-iap listener and finishes transactions. Never buy or finish through expo-iap yourself.
- `introEligible: null` means "couldn't tell", not `false`. `willRenew` never gates access.

## Modes

- **RevenuRat** (default): `apiKey` and `baseUrl`.
- **Device-only** (`verification: 'none'`): no server, no key, `setAccount` optional; the store decides. Give each product
  `entitlements` (default `['default']`). No consumables: `configure` throws.
- **Stub** (`enabled: false`, Expo Go, or no native module): never loads expo-iap. Fallback prices, purchases fail
  `store_unavailable`, and in RevenuRat mode subscribers keep access. Same API, one code path.

## Headless and tests

`expo-iap-kit/headless` (`createPurchases(config, deps)`, no React or React Native) and `expo-iap-kit/testing`
(`createFakeStore`, `createFakeRevenuRat`, `testDeps`) run the core in `bun test`.

Upgrading from 0.x: [MIGRATION.md](MIGRATION.md).
