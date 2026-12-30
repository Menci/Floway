import { test } from 'vitest';

import { billableUsageFromOpenAIResponsesResult, sumOpenAIResponsesUsage, type OpenAIResponsesUsage } from '../../../../../src/pipelines/chat/openai-responses/lib/usage.ts';
import { rawJsonNumber } from '@floway-dev/json-shared';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

const result = (usage: OpenAIResponsesResultEx['usage'], serviceTier?: string): OpenAIResponsesResultEx => ({
  id: 'resp_1', object: 'response', model: 'm', output: [], status: 'completed',
  error: null, incomplete_details: null,
  ...(usage !== undefined ? { usage } : {}),
  ...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
});

test('OpenAI Responses billable usage splits the inclusive input total into disjoint buckets', () => {
  assertEquals(billableUsageFromOpenAIResponsesResult(result({
    input_tokens: 100, output_tokens: 8, total_tokens: 108,
    input_tokens_details: { cached_tokens: 30, cache_write_tokens: 25 },
  })), { input: 45, cacheRead: 30, cacheWrite: 25, cacheWrite1h: 0, output: 8 });
});

test('OpenAI Responses billable usage forwards a served tier and drops the default', () => {
  assertEquals(billableUsageFromOpenAIResponsesResult(result({ input_tokens: 1, output_tokens: 1, total_tokens: 2 }, 'priority'))?.tier, 'priority');
  assertEquals(billableUsageFromOpenAIResponsesResult(result({ input_tokens: 1, output_tokens: 1, total_tokens: 2 }, 'default'))?.tier, undefined);
});

test('sumOpenAIResponsesUsage passes single-turn usage through verbatim and sums multi-turn breakdowns', () => {
  assertEquals(sumOpenAIResponsesUsage(undefined, null), undefined);

  const singleTurn = {
    input_tokens: 100,
    output_tokens: 25,
    total_tokens: 125,
    input_tokens_details: {
      cached_tokens: 20,
      cache_write_tokens: 30,
      cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 10 },
      audio_tokens: 5,
    },
    output_tokens_details: { reasoning_tokens: 7, audio_tokens: 2 },
  } as OpenAIResponsesUsage;
  assertEquals(sumOpenAIResponsesUsage(undefined, singleTurn), singleTurn);
  assertEquals(sumOpenAIResponsesUsage(singleTurn, null), singleTurn);

  const secondTurn = {
    input_tokens: 140,
    output_tokens: 35,
    total_tokens: 175,
    input_tokens_details: {
      cached_tokens: 50,
      cache_write_tokens: 15,
      cache_write_tokens_details: { ttl_30m_tokens: 15, ttl_12h_tokens: 0 },
      text_tokens: 12,
    },
    output_tokens_details: { reasoning_tokens: 8, text_tokens: 10 },
  } as OpenAIResponsesUsage;
  assertEquals(sumOpenAIResponsesUsage(singleTurn, secondTurn), {
    input_tokens: 240,
    output_tokens: 60,
    total_tokens: 300,
    input_tokens_details: {
      cached_tokens: 70,
      cache_write_tokens: 45,
      cache_write_tokens_details: { ttl_30m_tokens: 35, ttl_12h_tokens: 10 },
      audio_tokens: 5,
      text_tokens: 12,
    },
    output_tokens_details: { reasoning_tokens: 15, audio_tokens: 2, text_tokens: 10 },
  } as OpenAIResponsesUsage);

  // One-sided cache_write_tokens survives; omitted details stay absent.
  assertEquals(
    sumOpenAIResponsesUsage(
      { input_tokens: 50, output_tokens: 10, total_tokens: 60, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 20 } },
      { input_tokens: 40, output_tokens: 5, total_tokens: 45, input_tokens_details: { cached_tokens: 30 } },
    ),
    { input_tokens: 90, output_tokens: 15, total_tokens: 105, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 } },
  );
  assertEquals(
    sumOpenAIResponsesUsage(
      { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
    ),
    { input_tokens: 25, output_tokens: 45, total_tokens: 70 },
  );

  // Omitting total_tokens on either turn omits total_tokens from the combined result.
  assertEquals(
    sumOpenAIResponsesUsage(
      { input_tokens: 10, output_tokens: 20 },
      { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
    ),
    { input_tokens: 25, output_tokens: 45 },
  );

  assertThrows(
    () => sumOpenAIResponsesUsage(
      { input_tokens: rawJsonNumber('1e400'), output_tokens: 1 },
      { input_tokens: 1, output_tokens: 1 },
    ),
    RangeError,
  );
  assertThrows(
    () => billableUsageFromOpenAIResponsesResult(result({
      input_tokens: 10,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: rawJsonNumber('9007199254740991.4') },
    })),
    RangeError,
  );
});
