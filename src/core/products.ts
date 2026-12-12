import type { RawRow } from './ports';
import { num, str } from './rows';
import type { IntroOffer, Product, ProductConfig } from './types';

/*
 * Store products read structurally: expo-iap 4.x and 5.x both carry the
 * standardized `subscriptionOffers`, and 4.x keeps the older iOS fields that
 * StoreKit sometimes fills instead (its `introductoryOffer` intermittently comes
 * back nil while the offer is live; expo-iap then recovers it only into
 * `discountsIOS`).
 */

type Unit = 'day' | 'week' | 'month' | 'year';
const ISO_UNIT: Record<Unit, string> = { day: 'D', week: 'W', month: 'M', year: 'Y' };
const FROM_ISO: Record<string, Unit> = { D: 'day', W: 'week', M: 'month', Y: 'year' };

function isoPeriod(unit: unknown, count: unknown): string | null {
  const n = num(count);
  if (typeof unit !== 'string' || !(unit in ISO_UNIT) || n === null || n <= 0 || !Number.isInteger(n)) return null;
  return `P${n}${ISO_UNIT[unit as Unit]}`;
}

/** `P1W` × 3 → `P3W`. */
function multiply(iso: unknown, times: unknown): string | null {
  const m = typeof iso === 'string' ? iso.match(/^P(\d+)([DWMY])$/) : null;
  if (!m) return null;
  return isoPeriod(FROM_ISO[m[2]], Number(m[1]) * (num(times) ?? 1));
}

type Offer = RawRow & { period?: { unit?: unknown; value?: unknown } | null };

function offersOf(product: RawRow): Offer[] {
  return Array.isArray(product.subscriptionOffers) ? (product.subscriptionOffers as Offer[]).filter(Boolean) : [];
}

/** Play lists a base plan as an offer of its own, whose id is the base plan id. */
export function isBasePlan(offer: Offer): boolean {
  return offer.id === offer.basePlanIdAndroid;
}

/** The offer's whole length (period × count); a base plan's billing period when `once`. */
function offerPeriod(offer: Offer, once = false): string | null {
  const value = num(offer.period?.value);
  const times = once ? 1 : num(offer.periodCount) ?? num(offer.numberOfPeriodsIOS) ?? 1;
  return value === null ? null : isoPeriod(offer.period?.unit, value * times);
}

function asIntro(paymentMode: unknown, period: string | null, displayPrice: unknown): IntroOffer | null {
  if (!period) return null;
  if (paymentMode === 'free-trial') return { kind: 'trial', period };
  if (paymentMode === 'pay-as-you-go' || paymentMode === 'pay-up-front') {
    const price = str(displayPrice);
    return { kind: 'discount', period, ...(price && { displayPrice: price }) };
  }
  return null;
}

/** What a purchase may start with instead of the regular price: iOS introductory offers, every Play offer but the base plan. */
function introOffers(product: RawRow, os: 'ios' | 'android'): Offer[] {
  return offersOf(product).filter((o) => (os === 'android' ? !isBasePlan(o) : o.type === 'introductory'));
}

const isTrial = (o: Offer) => o.paymentMode === 'free-trial';
const isDiscount = (o: Offer) => o.paymentMode === 'pay-as-you-go' || o.paymentMode === 'pay-up-front';

export function introOfferOf(product: RawRow, os: 'ios' | 'android'): IntroOffer | null {
  const offers = introOffers(product, os);
  const best = offers.find(isTrial) ?? offers.find(isDiscount);
  if (best) return asIntro(best.paymentMode, offerPeriod(best), best.displayPrice);
  if (os === 'android') return null;

  const info = (product.subscriptionInfoIOS as { introductoryOffer?: Offer | null } | null)?.introductoryOffer;
  if (info) {
    const intro = asIntro(info.paymentMode, offerPeriod(info), info.displayPrice);
    if (intro) return intro;
  }
  const discounts = Array.isArray(product.discountsIOS) ? (product.discountsIOS as RawRow[]) : [];
  const discount = discounts.find((d) => d?.type === 'introductory');
  if (discount) {
    const intro = asIntro(discount.paymentMode, multiply(discount.subscriptionPeriod, discount.numberOfPeriods), discount.localizedPrice ?? discount.price);
    if (intro) return intro;
  }
  // Flat fields: the native layer already folds the period count into the number.
  return asIntro(
    product.introductoryPricePaymentModeIOS,
    isoPeriod(product.introductoryPriceSubscriptionPeriodIOS, product.introductoryPriceNumberOfPeriodsIOS),
    product.introductoryPriceIOS
  );
}

function periodOf(product: RawRow, os: 'ios' | 'android'): string | undefined {
  if (os === 'ios') {
    const info = (product.subscriptionInfoIOS as { subscriptionPeriod?: { unit?: unknown; value?: unknown } } | null)?.subscriptionPeriod;
    return isoPeriod(product.subscriptionPeriodUnitIOS, product.subscriptionPeriodNumberIOS) ?? isoPeriod(info?.unit, info?.value) ?? undefined;
  }
  const base = offersOf(product).find(isBasePlan);
  if (!base) return undefined;
  const phases = (base.pricingPhasesAndroid as { pricingPhaseList?: RawRow[] } | null)?.pricingPhaseList;
  return offerPeriod(base, true) ?? str(phases?.[phases.length - 1]?.billingPeriod) ?? undefined;
}

export function subscriptionGroupOf(product: RawRow): string | null {
  return str(product.subscriptionGroupIdIOS) ?? str((product.subscriptionInfoIOS as RawRow | null)?.subscriptionGroupId);
}

/** A store row as the contract's `Product`, or null when it can't be sold (no price; Play: a subscription without offers). */
export function toProduct(
  config: ProductConfig,
  row: RawRow,
  os: 'ios' | 'android',
  groupEligible: (group: string | null) => boolean | null
): Product | null {
  const displayPrice = str(row.displayPrice);
  const price = num(row.price);
  if (!displayPrice || price === null) return null;
  const subscription = config.type === 'auto_renewable';
  if (subscription && os === 'android' && offersOf(row).length === 0) return null;
  const intro = subscription ? introOfferOf(row, os) : null;
  const period = subscription ? periodOf(row, os) : undefined;
  return {
    id: config.id,
    type: config.type,
    title: str(row.displayName) ?? str(row.title) ?? config.id,
    displayPrice,
    price,
    currency: str(row.currency) ?? '',
    ...(period && { period }),
    ...(intro && { introOffer: intro }),
    // Play lists only the offers this account can still take.
    introEligible: !subscription ? null : os === 'android' ? intro !== null : groupEligible(subscriptionGroupOf(row)),
    fromStore: true,
  };
}

export function fallbackProduct(config: ProductConfig): Product | null {
  const f = config.fallbackPrice;
  if (!f) return null;
  return {
    id: config.id,
    type: config.type,
    title: config.id,
    displayPrice: f.displayPrice,
    price: f.price,
    currency: f.currency,
    introEligible: null,
    fromStore: false,
  };
}

/**
 * The Play offer a subscription purchase names: the one asked for, else the free
 * trial, else the discount, else the base plan (handpiece).
 */
export function playOffer(row: RawRow, offerId?: string): { token: string; kind: 'trial' | 'discount' | 'base' } | null {
  const offers = offersOf(row);
  const intro = offers.filter((o) => !isBasePlan(o));
  const pick =
    offerId !== undefined
      ? offers.find((o) => o.id === offerId)
      : intro.find(isTrial) ?? intro.find(isDiscount) ?? offers.find(isBasePlan);
  const token = pick ? str(pick.offerTokenAndroid) : null;
  if (!pick || !token) return null;
  return { token, kind: isBasePlan(pick) ? 'base' : isTrial(pick) ? 'trial' : 'discount' };
}
