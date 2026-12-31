import type { DecimalString } from './decimal.ts';
import { modelPricing, type ModelPricing, type PriceVector, type PricingThresholdCoordinate, tokenPricingEntry } from './pricing.ts';

type TokenRates = readonly [input: DecimalString, cacheRead: DecimalString, cacheWrite: DecimalString, output: DecimalString];
type ContextBands = readonly [standard: TokenRates, long: TokenRates];

const tokenRates = ([input_tokens, input_cache_read_tokens, input_cache_write_tokens, output_tokens]: TokenRates): PriceVector =>
  ({ input_tokens, input_cache_read_tokens, input_cache_write_tokens, output_tokens });

export const tokenContextBands = (inputTokens: PricingThresholdCoordinate) =>
  ({ base, ...tiers }: { base: ContextBands } & Record<string, ContextBands>): ModelPricing => modelPricing(
    tokenPricingEntry(tokenRates(base[0])),
    tokenPricingEntry(tokenRates(base[1]), { inputTokens }),
    ...Object.entries(tiers).flatMap(([serviceTier, [standard, long]]) => [
      tokenPricingEntry(tokenRates(standard), { serviceTier }),
      tokenPricingEntry(tokenRates(long), { serviceTier, inputTokens }),
    ]),
  );
