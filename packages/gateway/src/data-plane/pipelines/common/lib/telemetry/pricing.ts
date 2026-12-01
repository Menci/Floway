import type { Repo, UsageMetricRecord, UsageQuantities } from '../../../../../repo/types.ts';
import { usageMetrics } from '../../../../../repo/usage-metrics.ts';
import { priceRequest, type ModelPricing, type PricingRuntimeFacts, type PricingSelector } from '@floway-dev/protocols/common';

export interface PricedUsage {
  readonly selector: PricingSelector;
  readonly metrics: UsageMetricRecord[];
}

export const priceUsageQuantities = (
  pricing: ModelPricing | null,
  quantities: UsageQuantities,
  pricingFacts: PricingRuntimeFacts,
): PricedUsage => {
  const priced = priceRequest(pricing, pricingFacts);
  return {
    selector: priced.selector,
    metrics: usageMetrics(quantities, priced.rates),
  };
};

export type UsageRepoSubset = Pick<Repo, 'usage' | 'apiKeys'>;
