import type { TokenSummary, UsageMetric } from './types';
import type { DecimalString } from '@floway-dev/pricing';
import {
  decimalStringToPlottableNumber,
  formatCompactCount,
  formatCount,
  formatDecimalQuantity,
  formatUsd,
  NO_READING,
  usdFractionDigits,
} from '@floway-dev/web-lib';

export const summaryFieldForMetric = (metric: UsageMetric): keyof TokenSummary =>
  metric === 'input' ? 'prompt' : metric === 'cached' ? 'cacheRead' : metric;

// A compact spelling is three significant figures by construction, so unlike
// the exact labels it has no precision to keep.
export const formatCompactDecimalCount = (value: DecimalString, locale: string): string =>
  formatCompactCount(decimalStringToPlottableNumber(value), locale);

export const formatRatePercent = (rate: number | null): string =>
  rate === null ? NO_READING : `${rate.toFixed(1)}%`;

export const formatSummaryMetric = (
  summary: TokenSummary,
  metric: UsageMetric,
  locale: string,
): string => {
  const field = summaryFieldForMetric(metric);
  if (field === 'requests') return formatCount(summary.requests, locale);
  if (field === 'cost') return formatUsd(summary.cost);
  if (field === 'cachedRate') return formatRatePercent(summary.cachedRate);
  return formatDecimalQuantity(summary[field]);
};

export const formatMetricValue = (value: number, metric: UsageMetric, locale: string): string => {
  if (metric === 'cachedRate') return `${value.toFixed(0)}%`;
  if (metric === 'cost') {
    return value <= 0 ? '$0' : `$${value.toFixed(usdFractionDigits(boundary => value >= Number(boundary)))}`;
  }
  return metric === 'requests' ? formatCount(value, locale) : formatCompactCount(value, locale);
};
