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

export const metricConfig: Record<
  UsageMetric,
  { labelKey: string; kind: 'count' | 'cost' | 'tokens' | 'percent' }
> = {
  requests: { labelKey: 'monitoring.usage.metrics.requests', kind: 'count' },
  cost: { labelKey: 'monitoring.usage.metrics.cost', kind: 'cost' },
  total: { labelKey: 'monitoring.usage.metrics.total', kind: 'tokens' },
  input: { labelKey: 'monitoring.usage.metrics.input', kind: 'tokens' },
  output: { labelKey: 'monitoring.usage.metrics.output', kind: 'tokens' },
  prefill: { labelKey: 'monitoring.usage.metrics.prefill', kind: 'tokens' },
  cached: { labelKey: 'monitoring.usage.metrics.cached', kind: 'tokens' },
  cachedRate: {
    labelKey: 'monitoring.usage.metrics.cachedRate',
    kind: 'percent',
  },
  cacheCreation: {
    labelKey: 'monitoring.usage.metrics.cacheCreation',
    kind: 'tokens',
  },
};

// A metric id is the reader's vocabulary and a summary field is the algebra's;
// this pairing is the only place the two vocabularies meet, so what a metric
// sums stays defined once, in `summarizeCounters`.
export const summaryFieldForMetric = {
  requests: 'requests',
  cost: 'cost',
  total: 'total',
  input: 'prompt',
  output: 'output',
  prefill: 'prefill',
  cached: 'cacheRead',
  cacheCreation: 'cacheCreation',
  cachedRate: 'cachedRate',
} as const satisfies Record<UsageMetric, keyof TokenSummary>;

export const summaryMetrics: UsageMetric[][] = [
  ['requests', 'cost'],
  ['total', 'output'],
  ['input', 'prefill'],
  ['cached', 'cachedRate'],
  ['cacheCreation'],
];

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
  if (metric === 'requests') return formatCount(summary.requests, locale);
  if (metric === 'cost') return formatUsd(summary.cost);
  if (metric === 'cachedRate') return formatRatePercent(summary.cachedRate);
  return formatDecimalQuantity(summary[summaryFieldForMetric[metric]]);
};

export const formatMetricValue = (value: number, metric: UsageMetric, locale: string): string => {
  const { kind } = metricConfig[metric];
  if (kind === 'percent') return `${value.toFixed(0)}%`;
  if (kind === 'cost') {
    return value <= 0 ? '$0' : `$${value.toFixed(usdFractionDigits(boundary => value >= Number(boundary)))}`;
  }
  return kind === 'count' ? formatCount(value, locale) : formatCompactCount(value, locale);
};
