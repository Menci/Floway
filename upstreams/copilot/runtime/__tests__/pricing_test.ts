import { test } from 'vitest';

import { pricingForCopilotPublicModelId } from '../src/pricing.ts';
import { perMillionTokenRates, priceRequest, type PriceVector } from '@floway-dev/pricing';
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

  const msRate = published({ input_tokens: '0.042' });
  for (const id of ['microsoft-decision-1', 'microsoft-decision-1-1']) {
    const msDecision = pricingForCopilotPublicModelId(id);
    assertEquals(priceRequest(msDecision, { inputTokens: 0 }), { selector: {}, rates: msRate });
    assertEquals(priceRequest(msDecision, { inputTokens: 300000 }), { selector: {}, rates: msRate });
  }
});

test('Copilot prices Claude Opus 5.6 and Sonnet 5.6 at base standard rates without a Fast lane', () => {
  const opus56 = pricingForCopilotPublicModelId('claude-opus-5-6');
  const opus56Base = published({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' });
  assertEquals(priceRequest(opus56, { inputTokens: 250000 }), { selector: {}, rates: opus56Base });
  assertEquals(priceRequest(opus56, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: opus56Base });

  const sonnet56 = pricingForCopilotPublicModelId('claude-sonnet-5-6');
  const sonnet56Base = published({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' });
  assertEquals(priceRequest(sonnet56, { inputTokens: 250000 }), { selector: {}, rates: sonnet56Base });
  assertEquals(priceRequest(sonnet56, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: sonnet56Base });
});

test('Copilot prices Gemini Helium and post-promo Gemini 4 Carbon and Argon at single-band standard rates', () => {
  const helium = pricingForCopilotPublicModelId('gemini-helium');
  const heliumRates = published({ input_tokens: '1.5', input_cache_read_tokens: '0.075', output_tokens: '7.5' });
  assertEquals(priceRequest(helium, { inputTokens: 1000 }), { selector: {}, rates: heliumRates });
  assertEquals(priceRequest(helium, { inputTokens: 250000 }), { selector: {}, rates: heliumRates });
  assertEquals(priceRequest(helium, { serviceTier: 'priority', inputTokens: 1000 }), { selector: {}, rates: heliumRates });

  const carbonRates = published({ input_tokens: '4', input_cache_read_tokens: '0.2', output_tokens: '20' });
  for (const id of ['gemini-4-carbon', 'gemini-4-argon'] as const) {
    const pricing = pricingForCopilotPublicModelId(id);
    assertEquals(priceRequest(pricing, { inputTokens: 1000 }), { selector: {}, rates: carbonRates });
    assertEquals(priceRequest(pricing, { inputTokens: 250000 }), { selector: {}, rates: carbonRates });
  }
});

test('Copilot prices Claude Fable 5.2 at base standard rates without a Fast lane', () => {
  const fable = pricingForCopilotPublicModelId('claude-fable-5-2');
  const base = published({ input_tokens: '8', input_cache_read_tokens: '0.2', input_cache_write_tokens: '10', output_tokens: '40' });
  assertEquals(priceRequest(fable, { inputTokens: 250000 }), { selector: {}, rates: base });
  assertEquals(priceRequest(fable, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: base });
});

test('Copilot prices MAI Code 2 and MAI Code 2 Flash at single-band promotional rates', () => {
  const mai2 = pricingForCopilotPublicModelId('mai-code-2');
  const mai2Rates = published({ input_tokens: '0.5', input_cache_read_tokens: '0.025', output_tokens: '2.5' });
  assertEquals(priceRequest(mai2, { inputTokens: 300000 }), { selector: {}, rates: mai2Rates });

  const mai2Flash = pricingForCopilotPublicModelId('mai-code-2-flash');
  const mai2FlashRates = published({ input_tokens: '0.05', input_cache_read_tokens: '0.005', output_tokens: '0.25' });
  assertEquals(priceRequest(mai2Flash, { inputTokens: 300000 }), { selector: {}, rates: mai2FlashRates });
  assertEquals(priceRequest(mai2Flash, { serviceTier: 'auto', inputTokens: 1000 }), { selector: {}, rates: mai2FlashRates });
});

test('Copilot prices GPT-6.3 Astra across Standard and Fast context bands without Ultrafast or Flex', () => {
  const astra = pricingForCopilotPublicModelId('gpt-6.3-astra');
  const base = published({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' });
  const long = published({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' });
  const fast = published({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' });
  const fastLong = published({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' });

  assertEquals(priceRequest(astra, { inputTokens: 272000 }), { selector: {}, rates: base });
  assertEquals(priceRequest(astra, { inputTokens: 272001 }), { selector: { inputTokens: { operator: 'gt', value: 272000 } }, rates: long });
  assertEquals(priceRequest(astra, { serviceTier: 'priority', inputTokens: 272000 }), { selector: { serviceTier: 'priority' }, rates: fast });
  assertEquals(priceRequest(astra, { serviceTier: 'priority', inputTokens: 272001 }), {
    selector: { inputTokens: { operator: 'gt', value: 272000 }, serviceTier: 'priority' },
    rates: fastLong,
  });
  assertEquals(priceRequest(astra, { serviceTier: 'ultrafast', inputTokens: 1000 }), { selector: {}, rates: base });
  assertEquals(priceRequest(astra, { serviceTier: 'flex', inputTokens: 1000 }), { selector: {}, rates: base });
});
