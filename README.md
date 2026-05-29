# expo-iap-kit

Plug-and-play IAP subscriptions for Expo apps. iOS focused.

## Installation

```bash
npm install github:Crypto-Virus/expo-iap-kit
```

## Peer Dependencies

```bash
npx expo install expo-iap zustand @react-native-async-storage/async-storage
```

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
    await requestPurchase({
      type: 'subs',
      request: { ios: { sku } },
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

## API

### IAPKitProvider Props

| Prop | Type | Description |
|------|------|-------------|
| `productIds` | `string[]` | Array of subscription product IDs |
| `onPurchaseSuccess` | `(purchase) => void` | Called after successful purchase |
| `onPurchaseError` | `(error) => void` | Called on purchase error (not cancellation) |
| `onRestoreSuccess` | `() => void` | Called after successful restore |
| `onRestoreError` | `() => void` | Called on restore error |
| `onNoSubscriptionFound` | `() => void` | Called when restore finds no subscription |
| `onSubscriptionExpired` | `() => void` | Called when restored subscription is expired |

### useSubscription Store

| Property | Type | Description |
|----------|------|-------------|
| `isSubscribed` | `boolean` | Whether user has active subscription |
| `products` | `ProductSubscription[]` | Fetched product details |
| `loading` | `boolean` | Loading state |
| `isEligibleForIntro` | `boolean \| null` | Intro offer eligibility (iOS) |
| `expiresAt` | `number \| null` | Subscription expiration timestamp |

### useIAPContext

| Property | Type | Description |
|----------|------|-------------|
| `connected` | `boolean` | StoreKit connection status |
| `requestPurchase` | `function \| null` | Initiate purchase |
| `restorePurchases` | `() => Promise<void>` | Restore previous purchases |

## Notes

- iOS focused (Android support planned)
- Expo Go not supported (requires dev build)
- Subscription state persisted to AsyncStorage
- Expiration validated on app launch

## License

MIT
