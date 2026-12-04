import { test } from 'vitest';

import { pricingForCopilotPublicModelId } from '../src/pricing.ts';
import { perMillionTokenRates, priceRequest, type PriceVector } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

const published = (rates: PriceVector): PriceVector => perMillionTokenRates(rates);

test('Copilot decision models carry vendor input and prompt-caching rates without output charges', () => {
  const luna = pricingForCopilotPublicModelId('gpt-6-luna-decisions');
  const lunaBase = published({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125' });
  const lunaLong = published({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25' });

  assertEquals(priceRequest(luna, { inputTokens: 272000 }), { selector: {}, rates: lunaBase });
  assertEquals(priceRequest(luna, { inputTokens: 272001 }), {
    selector: { inputTokens: { operator: 'gt', value: 272000 } },
    rates: lunaLong,
  });
  // Decisions has no service_tier lane, so an unknown tier falls back to Base.
  assertEquals(priceRequest(luna, { serviceTier: 'priority', inputTokens: 1000 }), { selector: {}, rates: lunaBase });

  const msDecision = pricingForCopilotPublicModelId('microsoft-decision-1');
  const msRate = published({ input_tokens: '0.042' });
  assertEquals(priceRequest(msDecision, { inputTokens: 0 }), { selector: {}, rates: msRate });
  assertEquals(priceRequest(msDecision, { inputTokens: 300000 }), { selector: {}, rates: msRate });
});

test('Copilot prices Claude Fable 5.2 at base standard rates without a Fast lane', () => {
  const fable = pricingForCopilotPublicModelId('claude-fable-5-2');
  const base = published({ input_tokens: '8', input_cache_read_tokens: '0.2', input_cache_write_tokens: '10', output_tokens: '40' });
  assertEquals(priceRequest(fable, { inputTokens: 250000 }), { selector: {}, rates: base });
  assertEquals(priceRequest(fable, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: base });
});
