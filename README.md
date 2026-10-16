# expo-iap-kit

Device-gated IAP subscriptions for Expo apps. Two entry points:

- **`expo-iap-kit/headless`** — the purchase core. No React, no zustand, no
  storage, no runtime `expo-iap` import. Everything impure is injected, so the
  whole purchase/restore/entitlement state machine unit-tests in plain `bun test`
  with no native module. Use this when you own your own state layer.
- **`expo-iap-kit`** — the headless core plus a React provider, a zustand store,
  and AsyncStorage persistence. Use this to get a paywall working in an afternoon.

Entitlement is per **device**: the store is the only source of truth, and there is
no user account or server receipt validation. See [Scope](#scope).

## Installation

```bash
npm install github:Crypto-Virus/expo-iap-kit
```

## Peer Dependencies

```bash
npx expo install expo-iap zustand @react-native-async-storage/async-storage
```

`zustand`, `@react-native-async-storage/async-storage`, `expo-constants`, `react`
and `react-native` are all **optional** peers — the `headless` entry point needs
none of them.

## Usage

### 1. Wrap your app with IAPKitProvider

```tsx
import { IAPKitProvider } from 'expo-iap-kit';
import { Alert } from 'react-native';

export default function App() {
  return (
    <IAPKitProvider
      productIds={['my_weekly_sub', 'my_yearly_sub']}
      onPurchaseSuccess={() => {
        Alert.alert('Thank You!', 'Your subscription is now active.');
      }}
      onPurchaseError={(error) => {
        Alert.alert('Purchase Failed', error.message || 'Please try again.');
      }}
      onRestoreSuccess={() => {
        Alert.alert('Restored!', 'Your subscription has been restored.');
      }}
      onRestoreError={() => {
        Alert.alert('Restore Failed', 'Could not restore purchases.');
      }}
      onNoSubscriptionFound={() => {
        Alert.alert('Not Found', 'No active subscription found.');
      }}
      onSubscriptionExpired={() => {
        Alert.alert('Expired', 'Your subscription has expired.');
      }}
    >
      <YourApp />
    </IAPKitProvider>
  );
}
```

### 2. Use hooks anywhere in your app

```tsx
import { useSubscription, useIAPContext, getProductById } from 'expo-iap-kit';

function PaywallScreen() {
  const { isSubscribed, products, loading, isEligibleForIntro } = useSubscription();
  const { requestPurchase, restorePurchases, connected } = useIAPContext();

  const weeklyProduct = getProductById(products, 'my_weekly_sub');
  const yearlyProduct = getProductById(products, 'my_yearly_sub');

  const handlePurchase = async (sku: string) => {
    if (!requestPurchase) return;
    // `apple` / `google` are the canonical keys; `ios` / `android` are deprecated aliases.
    await requestPurchase({
      type: 'subs',
      request: { apple: { sku } },
    });
  };

  if (isSubscribed) {
    return <Text>You're subscribed!</Text>;
  }

  return (
    <View>
      <Button title="Subscribe Weekly" onPress={() => handlePurchase('my_weekly_sub')} />
      <Button title="Subscribe Yearly" onPress={() => handlePurchase('my_yearly_sub')} />
      <Button title="Restore Purchases" onPress={restorePurchases} />
    </View>
  );
}
```

## Utilities

```tsx
import {
  extractPrice,
  formatWeeklyPrice,
  calculateDiscountPercent,
  getTrialText,
  extractFreeTrial,
  describeIntroOffer,
  isExpoGo,
} from 'expo-iap-kit';

// Extract numeric price from product
const price = extractPrice(product?.price); // 9.99

// Format yearly price as weekly
formatWeeklyPrice(49.99, 'USD', 'year'); // "~$0.96/week"

// Calculate discount percentage
calculateDiscountPercent(5.99 * 52, 49.99); // 84

// Get trial period text from product
getTrialText(product); // "7-day" or null

// Or get the structured period, in the unit the store reports (no unit collapsing)
extractFreeTrial(product); // { count: 7, unit: 'day' } | null

// Check if running in Expo Go (IAP unavailable)
if (isExpoGo) {
  // Show message that purchases require dev build
}
```

### Trial detection across expo-iap v3 and v4

A StoreKit subscription's introductory offer surfaces in **up to five different
field shapes** depending on the expo-iap / openiap version and on StoreKit's own
behavior. `getTrialText` / `extractFreeTrial` probe all of them in priority order
and return the first match, in the unit the store reports it:

1. Flat `introductoryPrice*IOS` fields (classic; populated on v3 and often v4)
2. `subscriptionInfoIOS.introductoryOffer` (v4, deprecated)
3. `subscriptionOffers[]` (v4 standardized, cross-platform)
4. `discountsIOS[]` (ISO-8601 period; the **only** field populated when
   StoreKit returns `Product.SubscriptionInfo.introductoryOffer == nil` — a real,
   intermittent StoreKit bug where the offer still shows in the purchase sheet)
5. Android `subscriptionOfferDetailsAndroid` zero-priced pricing phase

Reading only the flat fields (the historical behavior) silently misses case 4,
so the paywall shows the regular CTA even though the purchase sheet offers a free
trial. Probing every shape is strictly more robust — it never returns *less* than
the single-source read, so it is safe across all supported expo-iap versions.

### Debugging a wrong paywall CTA

When the trial copy is missing or wrong, log `describeIntroOffer` **on-device**
(values differ between Expo Go, simulator, sandbox, and production):

```tsx
console.log(JSON.stringify(describeIntroOffer(yearlyProduct), null, 2));
```

It reports which field shape (if any) carried the trial, a per-source breakdown,
and the raw StoreKit inputs:

```jsonc
{
  "resolved": "3-day",
  "source": "discountsIOS",        // <- trial recovered from the JSON fallback
  "sources": {
    "flat": null,                  // StoreKit returned introductoryOffer = nil
    "subscriptionInfoIOS": null,
    "subscriptionOffers": null,
    "discountsIOS": { "count": 3, "unit": "day" },
    "android": null
  },
  "raw": {
    "introductoryPricePaymentModeIOS": "free-trial",
    "introductoryPriceSubscriptionPeriodIOS": null,
    "introductoryPriceNumberOfPeriodsIOS": null,
    "hasSubscriptionInfoIOS": true,
    "subscriptionGroupId": "21500001",
    "subscriptionOffersCount": 0,
    "discountsIOSCount": 1
  }
}
```

If `resolved` is null **and** every `sources` entry is null **and** the raw
fields are empty, the offer data isn't in the product at all — that's a native /
StoreKit issue (or an ineligible test account), not something JS can recover.

## Headless core

```ts
import {
  createIapCore,
  createExpoIapPort,
} from 'expo-iap-kit/headless';

const core = createIapCore({
  iap: createExpoIapPort(await import('expo-iap')),
  platform: { os: 'ios' },
  productIds: ['my_yearly_sub'],
  fallbackProducts: SHIPPED_PRICES,   // rendered when the store cannot answer
  storage: myStoragePort,             // omit to keep the core in memory
});

await core.connect();
const outcome = await core.purchase('my_yearly_sub');
// 'purchased' | 'cancelled' | 'pending' | 'already-owned' | 'failed'
```

Three behaviors are the reason this layer exists:

1. **Outcomes are distinguished.** A dismissed sheet, an Ask to Buy awaiting a
   parent, a real decline and "nothing was ever bought" are four different
   results, because they need four different responses. Alerting on a pending
   purchase produces duplicate requests; alerting on a cancellation is noise.
2. **An unreachable store never revokes access.** Every store call resolves to a
   `StoreAnswer`, and `applyStoreAnswer` returns the *previous object identity*
   when the answer is `{ok:false}` — so an offline subscriber keeps their
   entitlement and nothing is written to disk. Only an authoritative empty answer
   downgrades.
3. **Products always have prices.** A failed fetch returns `source: 'fallback'`
   with your shipped table rather than throwing. A paywall with stale prices
   converts; a blank one does not.

Test it with no native module:

```ts
import { createFakeIapPort, createFakeClock, iosPlatform } from 'expo-iap-kit/testing';
```

### Core API

| Method | Returns | Notes |
|---|---|---|
| `connect()` | `StoreAnswer<true>` | Idempotent; binds listeners once. A failure stays retryable. |
| `hydrate()` | `Entitlement` | Reads persisted state. Never overrides a live store answer. |
| `refreshEntitlement()` | `Entitlement` | Unchanged when the store cannot answer. |
| `getEntitlement()` | `Entitlement` | Synchronous snapshot. |
| `lastStoreError()` | `{code?, message?} \| null` | Why the last call could not be answered. |
| `subscribe(fn)` | `Unsubscribe` | Entitlement changes, including store-pushed ones. |
| `getProducts()` | `ProductsResult` | Never rejects. |
| `purchase(id)` | `PurchaseOutcome` | Acknowledges on success unless `deferFinish`. `'purchased'` carries `proof`. |
| `restore()` | `RestoreOutcome` | Decided once from every query, not from the first to answer. `'restored'` carries `proofs`. |
| `finish(purchase)` | `void` | Acknowledge exactly once; a failed finish stays retryable. |
| `checkIntroEligibility()` | `boolean \| null` | `null` means undetermined, never "not eligible". |
| `onPurchaseEvent(fn)` | `Unsubscribe` | Ask to Buy approvals and launch replays. |
| `dispose()` | `void` | Removes listeners and closes the connection. |

## Moving a subscription between accounts

One Apple ID holds one subscription per subscription group. When the same
person signs in to a second account in your app, StoreKit hands back the
subscription the first account already claimed, and a server that ties
subscriptions to accounts refuses it. Restore is how the user moves it: tapping
it is explicit consent, and the restore result carries the proof your server
needs.

The kit stays backend-free and only surfaces that proof. Every restored row with
a store token yields one `PurchaseProof`, deduped by token (restore pools two
store queries that usually report the same transaction):

```ts
interface PurchaseProof {
  platform: 'ios' | 'android';
  productId: string | null;
  transactionId: string | null;
  signedTransaction: string | null; // iOS StoreKit JWS
  purchaseToken: string | null;     // Android Play token
}
```

On restore, send `proofs[].signedTransaction` to your server. With RevenueRat,
that is `POST /v1/subscribers/:id/restore` with `signed_transactions`:

```tsx
<IAPKitProvider
  productIds={['my_weekly_sub', 'my_yearly_sub']}
  // The kit does not await this callback, so it must handle its own errors.
  onRestoreSuccess={async (purchases, proofs = []) => {
    const signed = proofs.flatMap((p) => p.signedTransaction ?? []);
    try {
      if (signed.length > 0) {
        const res = await fetch(`${API_URL}/v1/subscribers/${encodeURIComponent(userId)}/restore`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${PUBLIC_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ signed_transactions: signed }),
        });
        if (!res.ok) {
          const { code } = await res.json().catch(() => ({}));
          showRestoreError(code); // e.g. 'nothing_restorable'
          return;
        }
      }
      await refreshProfile();
    } catch {
      showRestoreError();
    }
  }}
>
```

Headless, the same list is on the outcome:

```ts
const outcome = await core.restore();
if (outcome.status === 'restored') await sendToServer(outcome.proofs);
```

- **Send the JWS, never the bare transaction id.** A transaction id is numeric
  and partly guessable; the JWS is signed by StoreKit and a server can verify it
  against Apple's root chain and your bundle id.
- **Move on Restore, not on every purchase.** StoreKit replays transactions at
  every launch, so moving automatically would bounce the subscription between
  two accounts that share a phone.
- A `'purchased'` outcome carries `proof` (or `null`) too, for a server that
  records purchases as they happen.
- `purchaseProof(row, platform)` and `purchaseProofs(rows, platform)` are
  exported from both entry points for store rows you read yourself.

## API

### IAPKitProvider Props

Everything in `UseIAPSetupConfig`, plus `children`.

| Prop | Type | Description |
|------|------|-------------|
| `productIds` | `string[]` | Subscription product IDs |
| `enabled` | `boolean` | Default `true`. `false` touches no store at all. |
| `deferFinish` | `boolean` | Default `false`. Hand acknowledgement to your callback. |
| `productType` | `'subs' \| 'in-app'` | Default `'subs'` |
| `isConsumable` | `boolean` | Default `false` |
| `fallbackProducts` | `RawProduct[]` | Prices to show when the store cannot answer |
| `mergeFallbacks` | `boolean` | Default `false`; keeps `products` store-truth |
| `iapPort` / `clock` / `logger` / `storage` | ports | Injection seams for tests |
| `onPurchaseSuccess` | `(purchase, finishTransaction) => void` | After a settled purchase |
| `onPurchaseError` | `(error) => void` | Real failures, plus `code: 'user-cancelled'` |
| `onPurchasePending` | `({code}) => void` | Ask to Buy / deferred payment. Not a failure. |
| `onRestoreSuccess` | `(purchases, proofs?) => void` | Restore found an entitlement. See [Moving a subscription between accounts](#moving-a-subscription-between-accounts) |
| `onRestoreError` | `(error?) => void` | The store could not answer |
| `onNoSubscriptionFound` | `() => void` | The store answered; nothing to restore |
| `onSubscriptionExpired` | `() => void` | Nothing to restore, and the user was subscribed |
| `onStoreUnavailable` | `(error) => void` | Connection failed |
| `onProductsError` | `(error) => void` | Product fetch fell back |

### useSubscription Store

| Property | Type | Description |
|----------|------|-------------|
| `isSubscribed` | `boolean` | Whether the device has an active subscription |
| `entitlement` | `Entitlement` | Full record: status, productId, expiresAt, willRenew, source |
| `products` | `ProductSubscription[]` | Raw store rows; keeps the last answer on a failed refetch |
| `fallbackProducts` | `ProductSubscription[]` | Your shipped table, never merged into `products` |
| `productsSource` | `'store' \| 'fallback' \| 'none'` | Whether `products` came from the store |
| `storeUnavailable` | `boolean` | The last store call could not be answered |
| `loading` | `boolean` | Loading state |
| `isEligibleForIntro` | `boolean \| null` | Intro offer eligibility (iOS); `null` is undetermined |
| `expiresAt` | `number \| null` | Subscription expiration timestamp |

Actions: `setSubscribed`, `setEntitlement`, `setLoading`, `setProducts`,
`setProductsResult`, `setStoreUnavailable`, `setCurrentPurchase`,
`setEligibleForIntro`, `reset`.

### useIAPContext

| Property | Type | Description |
|----------|------|-------------|
| `connected` | `boolean` | StoreKit connection status |
| `requestPurchase` | `function \| null` | Raw expo-iap pass-through; `null` when no store |
| `restorePurchases` | `() => Promise<void>` | Restore previous purchases |
| `finishTransaction` | `(purchase) => Promise<void>` | Acknowledge under `deferFinish` |

## Scope

What this handles:

- Subscriptions on iOS (StoreKit 2) and Android (Play Billing), expo-iap 3.4–4.x
- Auto-renew off but still inside the paid period — **access is kept**
- A 16-day grace window, matching Apple's billing retry
- Acknowledgement on both the promise and the event path, exactly once, and
  retryable when the store rejects the finish
- Intro free-trial detection across five different field shapes

What it does **not** handle:

- Server-side receipt validation or account-based entitlement — this is device
  gating. Anyone with a backend should validate there too; the kit only hands
  over the [proof](#moving-a-subscription-between-accounts) to validate.
- Upgrade/downgrade proration and offer selection
- Consumables end to end (`productType: 'in-app'` is wired but unexercised)
- Real-device coverage. Every test drives a fake port; StoreKit sandbox, Play
  Billing, Ask to Buy and promo redemption still need manual verification.

Android is code-complete but has not shipped to Play from this codebase.

## License

MIT
