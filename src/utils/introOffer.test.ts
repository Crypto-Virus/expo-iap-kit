import { describe, expect, test } from 'bun:test';
import {
  extractFreeTrial,
  describeIntroOffer,
  parseIso8601Period,
  formatPeriod,
} from './introOffer';
import { getTrialText } from './getTrialText';

// Partial product fixtures cast to `any` — we only populate the fields each
// source reads. Mirrors how openiap serializes a StoreKit subscription product.
const product = (fields: Record<string, unknown>): any => fields;

describe('parseIso8601Period', () => {
  test('single-component durations', () => {
    expect(parseIso8601Period('P3D')).toEqual({ count: 3, unit: 'day' });
    expect(parseIso8601Period('P1W')).toEqual({ count: 1, unit: 'week' });
    expect(parseIso8601Period('P2W')).toEqual({ count: 2, unit: 'week' });
    expect(parseIso8601Period('P6M')).toEqual({ count: 6, unit: 'month' });
    expect(parseIso8601Period('P1Y')).toEqual({ count: 1, unit: 'year' });
    expect(parseIso8601Period('P14D')).toEqual({ count: 14, unit: 'day' });
  });

  test('rejects malformed / non-string / multi-component', () => {
    expect(parseIso8601Period('')).toBeNull();
    expect(parseIso8601Period('3D')).toBeNull();
    expect(parseIso8601Period('P1M15D')).toBeNull();
    expect(parseIso8601Period('PT1H')).toBeNull();
    expect(parseIso8601Period('P0D')).toBeNull();
    expect(parseIso8601Period(null)).toBeNull();
    expect(parseIso8601Period(undefined)).toBeNull();
    expect(parseIso8601Period(7 as unknown)).toBeNull();
  });
});

describe('extractFreeTrial — reports the store unit (no unit collapsing)', () => {
  const fromDiscount = (iso: string) =>
    extractFreeTrial(
      product({
        discountsIOS: [
          { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: iso, numberOfPeriods: 1 },
        ],
      })
    );

  test('day-sourced trials stay in days (7-day is not collapsed to 1-week)', () => {
    expect(fromDiscount('P7D')).toEqual({ count: 7, unit: 'day' });
    expect(fromDiscount('P14D')).toEqual({ count: 14, unit: 'day' });
    expect(fromDiscount('P365D')).toEqual({ count: 365, unit: 'day' });
  });

  test('week/month/year sources keep their own unit', () => {
    expect(fromDiscount('P1W')).toEqual({ count: 1, unit: 'week' });
    expect(fromDiscount('P6M')).toEqual({ count: 6, unit: 'month' });
    expect(fromDiscount('P1Y')).toEqual({ count: 1, unit: 'year' });
  });
});

describe('formatPeriod', () => {
  test('formats the count-unit token without collapsing units', () => {
    expect(formatPeriod({ count: 1, unit: 'week' })).toBe('1-week');
    expect(formatPeriod({ count: 14, unit: 'day' })).toBe('14-day');
    expect(formatPeriod({ count: 7, unit: 'day' })).toBe('7-day');
    expect(formatPeriod(null)).toBeNull();
  });
});

describe('extractFreeTrial — flat introductoryPrice*IOS (expo-iap v3 / populated v4)', () => {
  test('weekly trial', () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'week',
          introductoryPriceNumberOfPeriodsIOS: '1',
        })
      )
    ).toEqual({ count: 1, unit: 'week' });
  });

  test('3-day trial', () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'day',
          introductoryPriceNumberOfPeriodsIOS: '3',
        })
      )
    ).toEqual({ count: 3, unit: 'day' });
  });

  test('non-free-trial intro (pay-as-you-go) is ignored', () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'pay-as-you-go',
          introductoryPriceSubscriptionPeriodIOS: 'month',
          introductoryPriceNumberOfPeriodsIOS: '3',
        })
      )
    ).toBeNull();
  });

  test("'empty' sentinel period is rejected", () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'empty',
          introductoryPriceNumberOfPeriodsIOS: '0',
        })
      )
    ).toBeNull();
  });
});

describe('extractFreeTrial — subscriptionInfoIOS.introductoryOffer', () => {
  test('reads when flat fields are absent', () => {
    expect(
      extractFreeTrial(
        product({
          subscriptionInfoIOS: {
            subscriptionGroupId: '21500001',
            introductoryOffer: {
              type: 'introductory',
              paymentMode: 'free-trial',
              period: { unit: 'week', value: 1 },
              periodCount: 1,
            },
          },
        })
      )
    ).toEqual({ count: 1, unit: 'week' });
  });

  test('folds periodCount into the count', () => {
    expect(
      extractFreeTrial(
        product({
          subscriptionInfoIOS: {
            subscriptionGroupId: 'g',
            introductoryOffer: {
              type: 'introductory',
              paymentMode: 'free-trial',
              period: { unit: 'day', value: 7 },
              periodCount: 2,
            },
          },
        })
      )
    ).toEqual({ count: 14, unit: 'day' }); // 7*2=14 days, reported in days
  });
});

describe('extractFreeTrial — subscriptionOffers[] (standardized)', () => {
  test('matches the introductory free-trial offer', () => {
    expect(
      extractFreeTrial(
        product({
          subscriptionOffers: [
            {
              type: 'introductory',
              paymentMode: 'free-trial',
              period: { unit: 'month', value: 1 },
              periodCount: 1,
            },
          ],
        })
      )
    ).toEqual({ count: 1, unit: 'month' });
  });

  test('ignores promotional offers even if free', () => {
    expect(
      extractFreeTrial(
        product({
          subscriptionOffers: [
            {
              type: 'promotional',
              paymentMode: 'free-trial',
              period: { unit: 'month', value: 1 },
              periodCount: 1,
            },
          ],
        })
      )
    ).toBeNull();
  });
});

describe('extractFreeTrial — discountsIOS[] (StoreKit-nil JSON fallback, the speed67 bug)', () => {
  // The exact failure mode: StoreKit returned introductoryOffer=nil, so the flat
  // fields and structured offers are empty; only discountsIOS (recovered from the
  // product JSON) carries the trial, with an ISO-8601 period string.
  test('reads an ISO-8601 free trial', () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'free-trial', // present but period/count null
          introductoryPriceSubscriptionPeriodIOS: null,
          introductoryPriceNumberOfPeriodsIOS: null,
          subscriptionInfoIOS: { subscriptionGroupId: 'g', introductoryOffer: null },
          subscriptionOffers: null,
          discountsIOS: [
            {
              type: 'introductory',
              paymentMode: 'free-trial',
              subscriptionPeriod: 'P3D',
              numberOfPeriods: 1,
            },
          ],
        })
      )
    ).toEqual({ count: 3, unit: 'day' });
  });

  test('reads P1W, P1Y, and P14D in their reported unit', () => {
    const make = (iso: string) =>
      extractFreeTrial(
        product({
          discountsIOS: [
            { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: iso, numberOfPeriods: 1 },
          ],
        })
      );
    expect(make('P1W')).toEqual({ count: 1, unit: 'week' });
    expect(make('P1Y')).toEqual({ count: 1, unit: 'year' });
    expect(make('P14D')).toEqual({ count: 14, unit: 'day' });
  });

  test('ignores a paid (pay-up-front) discount', () => {
    expect(
      extractFreeTrial(
        product({
          discountsIOS: [
            { type: 'introductory', paymentMode: 'pay-up-front', subscriptionPeriod: 'P1M', numberOfPeriods: 1 },
          ],
        })
      )
    ).toBeNull();
  });
});

describe('extractFreeTrial — Android', () => {
  test('reads the zero-priced trial phase', () => {
    expect(
      extractFreeTrial(
        product({
          subscriptionOfferDetailsAndroid: [
            {
              pricingPhases: {
                pricingPhaseList: [
                  { priceAmountMicros: '0', billingPeriod: 'P1W' },
                  { priceAmountMicros: '4990000', billingPeriod: 'P1M' },
                ],
              },
            },
          ],
        })
      )
    ).toEqual({ count: 1, unit: 'week' });
  });
});

describe('extractFreeTrial — precedence & negatives', () => {
  test('flat fields win when multiple sources agree', () => {
    expect(
      extractFreeTrial(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'week',
          introductoryPriceNumberOfPeriodsIOS: '1',
          discountsIOS: [
            { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P1W', numberOfPeriods: 1 },
          ],
        })
      )
    ).toEqual({ count: 1, unit: 'week' });
  });

  test('null product and empty product', () => {
    expect(extractFreeTrial(null)).toBeNull();
    expect(extractFreeTrial(product({}))).toBeNull();
  });
});

describe('getTrialText — output contract ("{count}-{unit}")', () => {
  const TOKEN = /^\d+-(day|week|month|year)$/;

  test('formats from each source', () => {
    expect(
      getTrialText(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'day',
          introductoryPriceNumberOfPeriodsIOS: '3',
        })
      )
    ).toBe('3-day');

    expect(
      getTrialText(
        product({
          discountsIOS: [
            { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P1Y', numberOfPeriods: 1 },
          ],
        })
      )
    ).toBe('1-year');
  });

  test('reports the store unit at the API boundary (7-day is not collapsed to 1-week)', () => {
    // The whole point of dropping normalization: a 7-day trial reads "7-day",
    // so the paywall shows "7 days free" rather than "1 week free".
    expect(
      getTrialText(
        product({
          introductoryPricePaymentModeIOS: 'free-trial',
          introductoryPriceSubscriptionPeriodIOS: 'day',
          introductoryPriceNumberOfPeriodsIOS: '7',
        })
      )
    ).toBe('7-day');
    expect(
      getTrialText(
        product({
          discountsIOS: [
            { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P7D', numberOfPeriods: 1 },
          ],
        })
      )
    ).toBe('7-day');
  });

  test('every non-null result matches the consumer token shape', () => {
    const fixtures = [
      { introductoryPricePaymentModeIOS: 'free-trial', introductoryPriceSubscriptionPeriodIOS: 'week', introductoryPriceNumberOfPeriodsIOS: '2' },
      { discountsIOS: [{ type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P14D', numberOfPeriods: 1 }] },
      { subscriptionInfoIOS: { subscriptionGroupId: 'g', introductoryOffer: { type: 'introductory', paymentMode: 'free-trial', period: { unit: 'month', value: 1 }, periodCount: 1 } } },
    ];
    for (const f of fixtures) {
      const text = getTrialText(product(f));
      expect(text).not.toBeNull();
      expect(text as string).toMatch(TOKEN);
    }
  });

  test('returns null when there is no trial', () => {
    expect(getTrialText(null)).toBeNull();
    expect(getTrialText(product({ introductoryPricePaymentModeIOS: 'pay-as-you-go' }))).toBeNull();
  });
});

describe('describeIntroOffer', () => {
  test('reports the winning source and per-source breakdown for the discountsIOS bug case', () => {
    const d = describeIntroOffer(
      product({
        introductoryPricePaymentModeIOS: 'free-trial',
        introductoryPriceSubscriptionPeriodIOS: null,
        introductoryPriceNumberOfPeriodsIOS: null,
        subscriptionInfoIOS: { subscriptionGroupId: '21500001', introductoryOffer: null },
        discountsIOS: [
          { type: 'introductory', paymentMode: 'free-trial', subscriptionPeriod: 'P3D', numberOfPeriods: 1 },
        ],
      })
    );
    expect(d.resolved).toBe('3-day');
    expect(d.source).toBe('discountsIOS');
    expect(d.sources.flat).toBeNull();
    expect(d.sources.discountsIOS).toEqual({ count: 3, unit: 'day' });
    expect(d.raw.hasSubscriptionInfoIOS).toBe(true);
    expect(d.raw.subscriptionGroupId).toBe('21500001');
    expect(d.raw.discountsIOSCount).toBe(1);
  });

  test('null product yields an all-null diagnostic', () => {
    const d = describeIntroOffer(null);
    expect(d.resolved).toBeNull();
    expect(d.source).toBeNull();
    expect(d.raw.hasSubscriptionInfoIOS).toBe(false);
  });
});
