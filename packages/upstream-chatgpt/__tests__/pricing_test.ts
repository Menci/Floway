import { test } from 'vitest';

import { pricingForChatGPTPublicModelId } from '../src/pricing.ts';
import { perMillionTokenRates, priceRequest, type PriceVector } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

const published = (rates: PriceVector): PriceVector => perMillionTokenRates(rates);

test('ChatGPT Daybreak slugs price the models their access programs resolve to', () => {
  // Blue is the GPT-5.6 Sol program, Red the GPT-5.6 Cyber one. Neither slug
  // advertises a service tier, so a priority selector stays on the base rates
  // rather than inheriting the Fast lane its underlying model sells elsewhere.
  const blue = pricingForChatGPTPublicModelId('gpt-daybreak-blue-latest');
  assertEquals(priceRequest(blue, { inputTokens: 272000 }).rates, published({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }));
  assertEquals(priceRequest(blue, { inputTokens: 272001 }).rates, published({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }));
  assertEquals(priceRequest(blue, { serviceTier: 'priority', inputTokens: 0 }).rates, published({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }));

  const cyber = published({ input_tokens: '12.5', input_cache_read_tokens: '1.25', input_cache_write_tokens: '15.625', output_tokens: '75' });
  const red = pricingForChatGPTPublicModelId('gpt-daybreak-red-latest');
  assertEquals(priceRequest(red, { inputTokens: 0 }).rates, cyber);
  // OpenAI's cyber card publishes no long-context band.
  assertEquals(priceRequest(red, { inputTokens: 372001 }).rates, cyber);
});

test('ChatGPT prices GPT-6.3 Astra across Standard and Fast context bands without Ultrafast or Flex', () => {
  const astra = pricingForChatGPTPublicModelId('gpt-6.3-astra');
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
  // GPT-6.3 Astra does not support Ultrafast or Flex; both fall back to Base.
  assertEquals(priceRequest(astra, { serviceTier: 'ultrafast', inputTokens: 1000 }), { selector: {}, rates: base });
  assertEquals(priceRequest(astra, { serviceTier: 'flex', inputTokens: 1000 }), { selector: {}, rates: base });
});
