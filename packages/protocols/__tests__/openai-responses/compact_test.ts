import { expect, test } from 'vitest';

import { parseJSONWithRawNumbers } from '../../src/common/json.ts';
import { decodeOpenAIResponsesCompactionResult, toCompactPayloadShape } from '../../src/openai-responses/compact.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('toCompactPayloadShape preserves compact cache controls', () => {
  assertEquals(toCompactPayloadShape({
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    prompt_cache_key: 'cache-key',
    prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    prompt_cache_retention: '24h',
    store: true,
  }), {
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    prompt_cache_key: 'cache-key',
    prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    prompt_cache_retention: '24h',
  });
});

test('decodeOpenAIResponsesCompactionResult normalizes rawJSON usage and rejects invalid payloads', () => {
  const body = parseJSONWithRawNumbers(
    '{"id":"cmp_1","object":"response.compaction","created_at":1700000000.0,"output":[{"type":"compaction","encrypted_content":"blob"}],"usage":{"input_tokens":10.0,"output_tokens":4.0,"total_tokens":14.0,"input_tokens_details":{"cached_tokens":2.0,"cache_write_tokens":1.0},"output_tokens_details":{"reasoning_tokens":0.0}}}',
  );
  const decoded = decodeOpenAIResponsesCompactionResult(body);
  expect(decoded.ok).toBe(true);
  if (decoded.ok) {
    expect(decoded.value.created_at).toBe(1700000000);
    expect(decoded.value.usage?.input_tokens_details).toEqual({ cached_tokens: 2, cache_write_tokens: 1 });
    expect(decoded.value.usage?.output_tokens_details).toEqual({ reasoning_tokens: 0 });
  }

  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', object: 'response.compaction', output: ['not-an-item'] }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_1',
    object: 'response.compaction',
    output: [],
    usage: { input_tokens: -1, output_tokens: 0, total_tokens: 0 },
  }).ok).toBe(false);
});

test('decodeOpenAIResponsesCompactionResult tolerates null optional fields and missing token detail counters', () => {
  const nullOptional = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_null',
    object: 'response.compaction',
    created_at: null,
    output: [{ type: 'compaction', encrypted_content: 'blob' }],
    usage: null,
  });
  expect(nullOptional).toEqual({
    ok: true,
    value: {
      id: 'cmp_null',
      object: 'response.compaction',
      output: [{ type: 'compaction', encrypted_content: 'blob' }],
      usage: null,
    },
  });

  const nullDetails = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_details_null',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      input_tokens_details: null,
      output_tokens_details: null,
    },
  });
  expect(nullDetails).toEqual({
    ok: true,
    value: {
      id: 'cmp_details_null',
      object: 'response.compaction',
      output: [],
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        total_tokens: 14,
      },
    },
  });

  const nullCounters = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_counters_null',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      input_tokens_details: { cached_tokens: null, cache_write_tokens: null },
      output_tokens_details: { reasoning_tokens: null },
    },
  });
  expect(nullCounters).toEqual({
    ok: true,
    value: {
      id: 'cmp_counters_null',
      object: 'response.compaction',
      output: [],
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        total_tokens: 14,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });

  const omittedCounters = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_counters_omitted',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      input_tokens_details: {},
      output_tokens_details: {},
    },
  });
  expect(omittedCounters).toEqual({
    ok: true,
    value: {
      id: 'cmp_counters_omitted',
      object: 'response.compaction',
      output: [],
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        total_tokens: 14,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });

  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad',
    object: 'response.compaction',
    created_at: 'not-a-number',
    output: [],
  }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad_details',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cached_tokens: -1 },
    },
  }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad_cache_write',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cache_write_tokens: 'bad' },
    },
  }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad_reasoning',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      output_tokens_details: { reasoning_tokens: -2 },
    },
  }).ok).toBe(false);
});
