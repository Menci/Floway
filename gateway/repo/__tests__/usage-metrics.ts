import type { TokenUsage, UsageMetricRecord, UsageRecord } from '@floway-dev/gateway-contracts';
import { tokenUsageQuantities, usageMetrics } from '@floway-dev/gateway-contracts';
import { decimalStringToNumber, type BillingMetric, type PriceVector } from '@floway-dev/protocols/common';

const TOKEN_METRIC_BY_USAGE_KEY = {
  input: 'input_tokens',
  input_cache_read: 'input_cache_read_tokens',
  input_cache_write: 'input_cache_write_tokens',
  input_cache_write_1h: 'input_cache_write_1h_tokens',
  input_image: 'input_image_tokens',
  output: 'output_tokens',
  output_image: 'output_image_tokens',
} as const satisfies Record<Exclude<keyof TokenUsage, 'tier'>, BillingMetric>;

export const tokenUsageMetrics = (tokens: TokenUsage, rates: PriceVector | null): UsageMetricRecord[] =>
  usageMetrics(tokenUsageQuantities(tokens), rates);

export const tokenCountsFromUsage = (record: UsageRecord): TokenUsage => Object.fromEntries(
  Object.entries(TOKEN_METRIC_BY_USAGE_KEY).flatMap(([key, metric]) => {
    const row = record.metrics.find(candidate => candidate.metric === metric);
    return row ? [[key, decimalStringToNumber(row.quantity)]] : [];
  }),
) as TokenUsage;

export const tokenRatesFromUsage = (record: UsageRecord): PriceVector | null => {
  const priced = record.metrics.filter(row => row.metric.endsWith('_tokens') && row.unitPrice !== null);
  return priced.length > 0 ? Object.fromEntries(priced.map(row => [row.metric, row.unitPrice])) as PriceVector : null;
};
