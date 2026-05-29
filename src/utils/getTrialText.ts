import type { ProductSubscription } from 'expo-iap';
import { extractFreeTrial, formatPeriod } from './introOffer';

/**
 * Return the introductory free-trial duration as a `"{count}-{unit}"` token
 * (e.g. `"3-day"`, `"1-week"`, `"1-year"`), or null when the product has no
 * free trial. Unit is always one of `day | week | month | year`.
 *
 * Detection spans every field shape used across expo-iap v3 and v4 (flat
 * `introductoryPrice*IOS`, `subscriptionInfoIOS.introductoryOffer`,
 * `subscriptionOffers`, `discountsIOS`, and Android pricing phases) — see
 * {@link extractFreeTrial}. For field-level diagnostics use `describeIntroOffer`.
 */
export function getTrialText(
  product: ProductSubscription | null
): string | null {
  return formatPeriod(extractFreeTrial(product));
}
