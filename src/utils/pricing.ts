/** ~4.33 weeks a month, 52 a year. */
export function calculateWeeklyPrice(price: number, period: 'month' | 'year'): number {
  return price / (period === 'month' ? 4.33 : 52);
}

export function calculateYearlyDiscount(monthlyPrice: number, yearlyPrice: number): number {
  const yearlyIfMonthly = monthlyPrice * 12;
  if (yearlyIfMonthly <= 0) return 0;
  return Math.round(((yearlyIfMonthly - yearlyPrice) / yearlyIfMonthly) * 100);
}

export function calculateDiscountPercent(regularPrice: number, discountedPrice: number): number {
  if (regularPrice <= 0) return 0;
  const percent = ((regularPrice - discountedPrice) / regularPrice) * 100;
  return Number.isFinite(percent) && percent > 0 ? Math.round(percent) : 0;
}

export function formatWeeklyPrice(price: number, currency: string, period: 'month' | 'year'): string {
  const formatted = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(calculateWeeklyPrice(price, period));
  return `~${formatted}/week`;
}

export function extractPrice(priceValue: number | string | null | undefined): number {
  if (priceValue == null) return 0;
  if (typeof priceValue === 'number') return priceValue;
  const cleaned = String(priceValue).replace(/[^0-9.,]/g, '');
  if (!cleaned) return 0;
  // A comma alone is a decimal separator ("3,99"); otherwise commas separate thousands.
  if (cleaned.includes(',') && !cleaned.includes('.')) return parseFloat(cleaned.replace(',', '.')) || 0;
  return parseFloat(cleaned.replace(/,/g, '')) || 0;
}
