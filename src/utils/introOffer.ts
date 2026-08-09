import type { ProductSubscription } from 'expo-iap';

/**
 * Introductory free-trial detection that works across expo-iap v3 and v4.
 *
 * Why this is not a one-liner: a StoreKit subscription's introductory offer
 * surfaces in up to five different shapes depending on the expo-iap / openiap
 * version AND on whether StoreKit's `Product.SubscriptionInfo.introductoryOffer`
 * came back populated (it intermittently returns `nil` even when the offer is
 * live — see https://developer.apple.com/forums/thread/707319). When that
 * happens the native layer recovers the offer from the product's JSON
 * representation and exposes it *only* on `discountsIOS`, where the period is an
 * ISO-8601 string. Reading just the flat `introductoryPrice*IOS` fields (the
 * historical approach) silently misses that case and the paywall shows the
 * regular CTA even though the purchase sheet offers the trial.
 *
 * We therefore probe every known location in priority order and return the first
 * match as an {@link IntroPeriod}, in the unit the store reports it (a 7-day trial
 * stays "7 days", not "1 week"). This is strictly more robust than the
 * single-source read — it never returns less, so it is safe for older expo-iap
 * versions that only populate the flat fields.
 */

/** The four real StoreKit period units (excludes the `empty`/`unknown` sentinels). */
export type TrialUnit = 'day' | 'week' | 'month' | 'year';

/** A free-trial duration normalized to a single display unit. `count` is a positive integer. */
export interface IntroPeriod {
  count: number;
  unit: TrialUnit;
}

/** Payment-mode token for a free trial — identical across `PaymentModeIOS` and the standardized `PaymentMode`. */
const FREE_TRIAL = 'free-trial';

const TRIAL_UNITS: readonly string[] = ['day', 'week', 'month', 'year'];

/** ISO-8601 single-component duration unit letter -> trial unit. */
const ISO_UNIT: Record<string, TrialUnit> = {
  D: 'day',
  W: 'week',
  M: 'month',
  Y: 'year',
};

function asTrialUnit(raw: unknown): TrialUnit | null {
  // Rejects 'empty' (SubscriptionPeriodIOS) and 'unknown' (SubscriptionPeriodUnit).
  return typeof raw === 'string' && TRIAL_UNITS.includes(raw)
    ? (raw as TrialUnit)
    : null;
}

function toPositiveInt(raw: unknown): number | null {
  const n =
    typeof raw === 'number' ? raw : parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Parse a single-component ISO-8601 duration (e.g. `"P3D"`, `"P1W"`, `"P6M"`, `"P1Y"`). */
export function parseIso8601Period(iso: unknown): IntroPeriod | null {
  if (typeof iso !== 'string') return null;
  const m = iso.match(/^P(\d+)([DWMY])$/);
  if (!m) return null;
  const count = toPositiveInt(m[1]);
  const unit = ISO_UNIT[m[2]];
  return count && unit ? { count, unit } : null;
}

/**
 * Format an {@link IntroPeriod} as the `"{count}-{unit}"` token consumers expect
 * (or null). The period is reported in the unit the store provided — units are
 * never collapsed, so a 7-day trial stays `"7-day"` rather than `"1-week"`.
 */
export function formatPeriod(period: IntroPeriod | null): string | null {
  if (!period) return null;
  const { count, unit } = period;
  return count > 0 ? `${count}-${unit}` : null;
}

// ── structural views over the product ───────────────────────────────────────
// Read through a loose structural type rather than expo-iap's exported types so
// the same code compiles and runs against both v3 and v4 (whose `ProductSubscription`
// shapes differ). Every access is guarded, so absent fields simply yield null.

interface PeriodLike {
  unit?: unknown; // SubscriptionPeriodIOS | SubscriptionPeriodUnit
  value?: unknown; // number
}

interface OfferLike {
  paymentMode?: unknown;
  type?: unknown;
  period?: PeriodLike | null;
  periodCount?: unknown;
  numberOfPeriodsIOS?: unknown;
}

interface DiscountIOSLike {
  paymentMode?: unknown;
  type?: unknown;
  subscriptionPeriod?: unknown; // ISO-8601 string
  numberOfPeriods?: unknown;
}

interface AndroidPhaseLike {
  priceAmountMicros?: unknown;
  billingPeriod?: unknown;
}

interface AndroidOfferLike {
  pricingPhases?: { pricingPhaseList?: AndroidPhaseLike[] | null } | null;
}

interface IntroFields {
  // Flat iOS fields (always present on the v3/v4 type; may be empty at runtime).
  introductoryPricePaymentModeIOS?: unknown;
  introductoryPriceSubscriptionPeriodIOS?: unknown;
  introductoryPriceNumberOfPeriodsIOS?: unknown;
  // Structured iOS sources.
  subscriptionInfoIOS?: {
    introductoryOffer?: OfferLike | null;
    subscriptionGroupId?: unknown;
  } | null;
  subscriptionOffers?: OfferLike[] | null;
  discountsIOS?: DiscountIOSLike[] | null;
  subscriptionGroupIdIOS?: unknown; // top-level, added in newer openiap
  // Android.
  subscriptionOfferDetailsAndroid?: AndroidOfferLike[] | null;
}

/**
 * Resolve a product's subscription group id, preferring the deprecated
 * `subscriptionInfoIOS.subscriptionGroupId` and falling back to the newer
 * top-level `subscriptionGroupIdIOS`. Returns null when absent or empty.
 */
export function getSubscriptionGroupId(
  product: ProductSubscription | null
): string | null {
  const f = (product ?? {}) as unknown as IntroFields;
  const id =
    f.subscriptionInfoIOS?.subscriptionGroupId ?? f.subscriptionGroupIdIOS;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** Resolve a free trial from a single offer object (`SubscriptionOfferIOS` / standardized `SubscriptionOffer`). */
function offerToTrial(offer: OfferLike | null | undefined): IntroPeriod | null {
  if (!offer || offer.paymentMode !== FREE_TRIAL) return null;
  const unit = asTrialUnit(offer.period?.unit);
  const value = toPositiveInt(offer.period?.value);
  if (!unit || !value) return null;
  // periodCount is how many times the period repeats (1 for a trial). Fold it in
  // to match the native flat-field math (`normalized.value * periodCount`).
  const reps =
    toPositiveInt(offer.periodCount) ??
    toPositiveInt(offer.numberOfPeriodsIOS) ??
    1;
  return { count: value * reps, unit };
}

function fromFlatFields(f: IntroFields): IntroPeriod | null {
  if (f.introductoryPricePaymentModeIOS !== FREE_TRIAL) return null;
  const unit = asTrialUnit(f.introductoryPriceSubscriptionPeriodIOS);
  // The native layer already folds periodCount into this count, so use it as-is.
  const count = toPositiveInt(f.introductoryPriceNumberOfPeriodsIOS);
  return unit && count ? { count, unit } : null;
}

function fromSubscriptionInfo(f: IntroFields): IntroPeriod | null {
  return offerToTrial(f.subscriptionInfoIOS?.introductoryOffer);
}

function fromSubscriptionOffers(f: IntroFields): IntroPeriod | null {
  if (!Array.isArray(f.subscriptionOffers)) return null;
  for (const offer of f.subscriptionOffers) {
    // Only the introductory offer renders as a default free trial; promotional
    // offers require a signed code and never appear unprompted.
    if (offer?.type === 'introductory') {
      const trial = offerToTrial(offer);
      if (trial) return trial;
    }
  }
  return null;
}

function fromDiscountsIOS(f: IntroFields): IntroPeriod | null {
  if (!Array.isArray(f.discountsIOS)) return null;
  for (const discount of f.discountsIOS) {
    if (discount?.type === 'introductory' && discount.paymentMode === FREE_TRIAL) {
      const base = parseIso8601Period(discount.subscriptionPeriod);
      if (!base) continue;
      const reps = toPositiveInt(discount.numberOfPeriods) ?? 1;
      return { count: base.count * reps, unit: base.unit };
    }
  }
  return null;
}

function isZeroMicros(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw === 'number') return raw === 0;
  if (typeof raw !== 'string' || raw.trim() === '') return false;
  return Number(raw) === 0;
}

function fromAndroid(f: IntroFields): IntroPeriod | null {
  if (!Array.isArray(f.subscriptionOfferDetailsAndroid)) return null;
  for (const offer of f.subscriptionOfferDetailsAndroid) {
    const phases = offer?.pricingPhases?.pricingPhaseList;
    if (!Array.isArray(phases)) continue;
    for (const phase of phases) {
      // A free-trial pricing phase is billed at zero micros. Play returns the
      // amount as a string, expo-iap's Android bridge has returned it as a
      // number — compare numerically so neither shape is missed.
      if (phase != null && isZeroMicros(phase.priceAmountMicros)) {
        const trial = parseIso8601Period(phase.billingPeriod);
        if (trial) return trial;
      }
    }
  }
  return null;
}

/**
 * Extract the introductory free-trial period from a subscription product,
 * probing every known field shape. Returns null when there is no free trial
 * (or the offer is a paid intro like pay-as-you-go / pay-up-front).
 */
export function extractFreeTrial(
  product: ProductSubscription | null
): IntroPeriod | null {
  if (!product) return null;
  const f = product as unknown as IntroFields;
  // Return the first source that carries a trial, in the unit it reported it.
  return (
    fromFlatFields(f) ??
    fromSubscriptionInfo(f) ??
    fromSubscriptionOffers(f) ??
    fromDiscountsIOS(f) ??
    fromAndroid(f)
  );
}

/** Which field shape a trial was resolved from (for diagnostics). */
export type IntroOfferSource =
  | 'flat'
  | 'subscriptionInfoIOS'
  | 'subscriptionOffers'
  | 'discountsIOS'
  | 'android';

export interface IntroOfferDiagnostics {
  /** The final `"{count}-{unit}"` token, or null. */
  resolved: string | null;
  /** Which source won, or null if no trial was found. */
  source: IntroOfferSource | null;
  /** Per-source results — shows exactly which shapes the product populated. */
  sources: Record<IntroOfferSource, IntroPeriod | null>;
  /** Raw inputs, handy when nothing resolves and you need to see what StoreKit returned. */
  raw: {
    introductoryPricePaymentModeIOS: unknown;
    introductoryPriceSubscriptionPeriodIOS: unknown;
    introductoryPriceNumberOfPeriodsIOS: unknown;
    hasSubscriptionInfoIOS: boolean;
    subscriptionGroupId: unknown;
    subscriptionOffersCount: number;
    discountsIOSCount: number;
  };
}

/**
 * Diagnose intro-offer detection for a product. Use on-device to see which
 * field shape (if any) carries the trial — invaluable when the paywall CTA is
 * wrong and you need to know whether the data is missing entirely (a native /
 * StoreKit issue) or just in an unexpected field (handled here).
 *
 * @example
 * console.log(JSON.stringify(describeIntroOffer(yearlyProduct), null, 2));
 */
export function describeIntroOffer(
  product: ProductSubscription | null
): IntroOfferDiagnostics {
  const f = (product ?? {}) as unknown as IntroFields;
  const sources: Record<IntroOfferSource, IntroPeriod | null> = {
    flat: fromFlatFields(f),
    subscriptionInfoIOS: fromSubscriptionInfo(f),
    subscriptionOffers: fromSubscriptionOffers(f),
    discountsIOS: fromDiscountsIOS(f),
    android: fromAndroid(f),
  };
  // `sources` is built in precedence order, and string keys iterate in
  // insertion order — so the first populated key is the winning source.
  const source =
    (Object.keys(sources) as IntroOfferSource[]).find((key) => sources[key]) ??
    null;
  return {
    resolved: source ? formatPeriod(sources[source]) : null,
    source,
    sources,
    raw: {
      introductoryPricePaymentModeIOS: f.introductoryPricePaymentModeIOS ?? null,
      introductoryPriceSubscriptionPeriodIOS:
        f.introductoryPriceSubscriptionPeriodIOS ?? null,
      introductoryPriceNumberOfPeriodsIOS:
        f.introductoryPriceNumberOfPeriodsIOS ?? null,
      hasSubscriptionInfoIOS: !!f.subscriptionInfoIOS,
      subscriptionGroupId: getSubscriptionGroupId(product),
      subscriptionOffersCount: Array.isArray(f.subscriptionOffers)
        ? f.subscriptionOffers.length
        : 0,
      discountsIOSCount: Array.isArray(f.discountsIOS) ? f.discountsIOS.length : 0,
    },
  };
}
