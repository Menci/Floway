import { test } from 'vitest';

import { pricingForClaudeCodePublicModelId } from '../src/pricing.ts';
import { perMillionTokenRates, priceRequest, type PriceVector } from '@floway-dev/pricing';
import { assertEquals } from '@floway-dev/test-utils';

const published = (rates: PriceVector): PriceVector => perMillionTokenRates(rates);

test('Claude Opus 5.6 and Sonnet 5.6 use base 0.05x cache-read pricing without Fast mode on the Claude API', () => {
  const opus56 = pricingForClaudeCodePublicModelId('claude-opus-5-6');
  const opus56Base = published({
    input_tokens: '4',
    input_cache_read_tokens: '0.2',
    input_cache_write_tokens: '5',
    input_cache_write_1h_tokens: '8',
    output_tokens: '20',
  });
  assertEquals(priceRequest(opus56, { inputTokens: 250000 }), { selector: {}, rates: opus56Base });
  assertEquals(priceRequest(opus56, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: opus56Base });

  const sonnet56 = pricingForClaudeCodePublicModelId('claude-sonnet-5-6');
  const sonnet56Base = published({
    input_tokens: '2',
    input_cache_read_tokens: '0.1',
    input_cache_write_tokens: '2.5',
    input_cache_write_1h_tokens: '4',
    output_tokens: '10',
  });
  assertEquals(priceRequest(sonnet56, { inputTokens: 250000 }), { selector: {}, rates: sonnet56Base });
  assertEquals(priceRequest(sonnet56, { serviceTier: 'fast', inputTokens: 1000 }), { selector: {}, rates: sonnet56Base });
});

test('Claude Fable 5.2 and Mythos 5.2 share base and 2x fast-mode pricing', () => {
  const base = published({
    input_tokens: '8',
    input_cache_read_tokens: '0.2',
    input_cache_write_tokens: '10',
    input_cache_write_1h_tokens: '16',
    output_tokens: '40',
  });
  const fast = published({
    input_tokens: '16',
    input_cache_read_tokens: '0.4',
    input_cache_write_tokens: '20',
    input_cache_write_1h_tokens: '32',
    output_tokens: '80',
  });

  for (const modelId of ['claude-fable-5-2', 'claude-mythos-5-2'] as const) {
    const pricing = pricingForClaudeCodePublicModelId(modelId);
    assertEquals(priceRequest(pricing, { inputTokens: 250000 }), { selector: {}, rates: base });
    assertEquals(priceRequest(pricing, { serviceTier: 'fast', inputTokens: 250000 }), {
      selector: { serviceTier: 'fast' },
      rates: fast,
    });
  }
});

test('pre-4.6 Claude models resolve pricing by de-dated public model id', () => {
  const sonnet = pricingForClaudeCodePublicModelId('claude-sonnet-4-5');
  assertEquals(priceRequest(sonnet, { inputTokens: 1000 }), {
    selector: {},
    rates: published({
      input_tokens: '3',
      input_cache_read_tokens: '0.3',
      input_cache_write_tokens: '3.75',
      input_cache_write_1h_tokens: '6',
      output_tokens: '15',
    }),
  });
  assertEquals(pricingForClaudeCodePublicModelId('claude-sonnet-4-5-20250929'), null);
});
