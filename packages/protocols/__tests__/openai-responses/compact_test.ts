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

test('decodeOpenAIResponsesCompactionResult normalizes full valid usage including rawJSON numbers', () => {
  const body = parseJSONWithRawNumbers(
    '{"id":"cmp_1","object":"response.compaction","created_at":1700000000.0,"output":[{"type":"compaction","encrypted_content":"blob"}],"usage":{"input_tokens":10.0,"output_tokens":4.0,"total_tokens":14.0,"input_tokens_details":{"cached_tokens":2.0,"cache_write_tokens":1.0},"output_tokens_details":{"reasoning_tokens":0.0}}}',
  );
  const decoded = decodeOpenAIResponsesCompactionResult(body);
  expect(decoded.ok).toBe(true);
  if (decoded.ok) {
    expect(decoded.value.created_at).toBe(1700000000);
    expect(decoded.value.usage).toEqual({
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
      input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
  }
});

test('decodeOpenAIResponsesCompactionResult derives omitted total_tokens and tolerates incomplete or anomalous usage objects', () => {
  const omittedTotal = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_no_total',
    object: 'response.compaction',
    output: [{ type: 'compaction', encrypted_content: 'blob' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  expect(omittedTotal).toEqual({
    ok: true,
    value: {
      id: 'cmp_no_total',
      object: 'response.compaction',
      output: [{ type: 'compaction', encrypted_content: 'blob' }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  });

  const nullTotalRaw = decodeOpenAIResponsesCompactionResult(parseJSONWithRawNumbers(
    '{"id":"cmp_null_total","object":"response.compaction","output":[],"usage":{"input_tokens":12.0,"output_tokens":3.0,"total_tokens":null}}',
  ));
  expect(nullTotalRaw).toEqual({
    ok: true,
    value: {
      id: 'cmp_null_total',
      object: 'response.compaction',
      output: [],
      usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
    },
  });

  // Partial or empty usage objects and anomalous counters do not turn a valid 200 into Err.
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_partial',
    object: 'response.compaction',
    output: [],
    usage: { input_tokens: 10 },
  })).toEqual({
    ok: true,
    value: {
      id: 'cmp_partial',
      object: 'response.compaction',
      output: [],
      usage: { input_tokens: 10 },
    },
  });

  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_empty_usage',
    object: 'response.compaction',
    output: [],
    usage: {},
  })).toEqual({
    ok: true,
    value: {
      id: 'cmp_empty_usage',
      object: 'response.compaction',
      output: [],
      usage: {},
    },
  });

  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_anomalous_usage',
    object: 'response.compaction',
    output: [],
    usage: {
      input_tokens: -1,
      output_tokens: 0,
      input_tokens_details: { cached_tokens: -1, cache_write_tokens: 'bad' },
      output_tokens_details: { reasoning_tokens: -2 },
    },
  }).ok).toBe(true);

  const overflowDerived = decodeOpenAIResponsesCompactionResult({
    id: 'cmp_overflow_sum',
    object: 'response.compaction',
    output: [],
    usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 10 },
  });
  expect(overflowDerived).toEqual({
    ok: true,
    value: {
      id: 'cmp_overflow_sum',
      object: 'response.compaction',
      output: [],
      usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 10 },
    },
  });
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
});

test('decodeOpenAIResponsesCompactionResult strictly rejects invalid core compaction structure', () => {
  expect(decodeOpenAIResponsesCompactionResult(null).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ object: 'response.compaction', output: [] }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', output: [] }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', object: 'response.compaction' }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', object: 'response.compaction', output: 'not-array' }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', object: 'response.compaction', output: ['not-an-item'] }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({ id: 'cmp_1', object: 'response.compaction', output: [{}] }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad_created_at',
    object: 'response.compaction',
    created_at: 'not-a-number',
    output: [],
  }).ok).toBe(false);
  expect(decodeOpenAIResponsesCompactionResult({
    id: 'cmp_bad_usage_type',
    object: 'response.compaction',
    output: [],
    usage: 'not-an-object',
  }).ok).toBe(false);
});
