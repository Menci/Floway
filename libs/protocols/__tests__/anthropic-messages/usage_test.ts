import { expect, test } from 'vitest';

import { mergeAnthropicMessagesUsageSnapshot, anthropicMessagesUsageSnapshot, splitAnthropicMessagesCacheCreationTokens } from '../../src/anthropic-messages/usage.ts';
import { rawJsonNumber } from '@floway-dev/json-shared';

test.each([
  [{ cache_creation_input_tokens: 9 }, { cacheWrite: 9, cacheWrite1h: 0 }],
  [{ cache_creation_input_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 5 } }, { cacheWrite: 4, cacheWrite1h: 5 }],
  [{ cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 } }, { cacheWrite: 4, cacheWrite1h: 5 }],
])('Anthropic Messages cache creation splits partial TTL detail %#', (usage, expected) => {
  expect(splitAnthropicMessagesCacheCreationTokens(usage)).toEqual(expected);
});

test('Anthropic Messages cache creation rejects inconsistent totals', () => {
  expect(() => splitAnthropicMessagesCacheCreationTokens({
    cache_creation_input_tokens: 9,
    cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 },
  })).toThrowError();
  expect(() => splitAnthropicMessagesCacheCreationTokens({
    cache_creation_input_tokens: 4,
    cache_creation: { ephemeral_1h_input_tokens: 5 },
  })).toThrowError();
});

test('Anthropic Messages usage snapshots merge cumulative counters while preserving initial metadata', () => {
  const start = anthropicMessagesUsageSnapshot({
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 9,
    speed: 'fast',
    cache_creation: { ephemeral_1h_input_tokens: 5 },
  });
  expect(mergeAnthropicMessagesUsageSnapshot(start, {
    input_tokens: 11,
    output_tokens: 2,
    cache_creation_input_tokens: 10,
  })).toEqual({
    input_tokens: 11,
    output_tokens: 2,
    cache_creation_input_tokens: 10,
    cache_creation: { ephemeral_1h_input_tokens: 5 },
    speed: 'fast',
  });
});

test('Anthropic Messages usage snapshots keep counters a later null does not restate', () => {
  const start = anthropicMessagesUsageSnapshot({
    input_tokens: 11,
    output_tokens: 0,
    cache_creation_input_tokens: 9,
    cache_read_input_tokens: 4,
    output_tokens_details: { thinking_tokens: 3 },
  });
  expect(mergeAnthropicMessagesUsageSnapshot(start, {
    input_tokens: null,
    output_tokens: 2,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    output_tokens_details: null,
  })).toEqual({
    input_tokens: 11,
    output_tokens: 2,
    cache_creation_input_tokens: 9,
    cache_read_input_tokens: 4,
    output_tokens_details: { thinking_tokens: 3 },
  });
});

test('Anthropic Messages usage snapshots preserve nullable iterations and isolate all nested iteration data', () => {
  expect(anthropicMessagesUsageSnapshot({ output_tokens: 0, iterations: null })).toEqual({ output_tokens: 0, iterations: null });

  const source = [{
    type: 'compaction' as const,
    input_tokens: 7,
    output_tokens: 1,
    cache_creation_input_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 0 },
    provider_metadata: {
      attempts: [{ regions: ['us-east', 'us-west'] }],
    },
  }];
  const snapshot = anthropicMessagesUsageSnapshot({ output_tokens: 0, iterations: source });
  source[0].cache_creation.ephemeral_5m_input_tokens = 9;
  source[0].provider_metadata.attempts[0].regions.push('eu-west');

  expect(snapshot.iterations).toEqual([{
    type: 'compaction' as const,
    input_tokens: 7,
    output_tokens: 1,
    cache_creation_input_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 0 },
    provider_metadata: {
      attempts: [{ regions: ['us-east', 'us-west'] }],
    },
  }]);
  expect(mergeAnthropicMessagesUsageSnapshot(snapshot, { output_tokens: 1, iterations: null }).iterations).toEqual(snapshot.iterations);
});

test('Anthropic Messages usage snapshots accept RawJsonNumber counters and clone iterations containing RawJsonNumber without DataCloneError', () => {
  const rawCount = rawJsonNumber('1e2');
  const snapshot = anthropicMessagesUsageSnapshot({
    input_tokens: rawJsonNumber('10.0'),
    output_tokens: rawJsonNumber('2.0'),
    cache_creation_input_tokens: rawJsonNumber('9.0'),
    cache_creation: { ephemeral_1h_input_tokens: rawJsonNumber('5.0') },
    iterations: [{
      type: 'compaction',
      input_tokens: rawCount,
      output_tokens: rawJsonNumber('1.0'),
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    }],
  });

  expect(snapshot.input_tokens).toBe(10);
  expect(snapshot.output_tokens).toBe(2);
  expect(splitAnthropicMessagesCacheCreationTokens({
    cache_creation_input_tokens: rawJsonNumber('9.0'),
    cache_creation: { ephemeral_1h_input_tokens: rawJsonNumber('5.0') },
  })).toEqual({ cacheWrite: 4, cacheWrite1h: 5 });
  expect(snapshot.iterations?.[0]?.input_tokens).toBe(rawCount);
});

test('Anthropic Messages usage snapshots reject non-finite and sub-ULP fractional RawJsonNumber counters', () => {
  expect(() => anthropicMessagesUsageSnapshot({
    output_tokens: rawJsonNumber('1e400'),
  })).toThrow(RangeError);
  expect(() => anthropicMessagesUsageSnapshot({
    output_tokens: 1,
    cache_creation: { ephemeral_1h_input_tokens: rawJsonNumber('9007199254740991.4') },
  })).toThrow(RangeError);
  const start = anthropicMessagesUsageSnapshot({ output_tokens: 1 });
  expect(() => mergeAnthropicMessagesUsageSnapshot(start, {
    output_tokens: 2,
    input_tokens: rawJsonNumber('1e400'),
  })).toThrow(RangeError);
});
