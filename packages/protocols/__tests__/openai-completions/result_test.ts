import { expect, test } from 'vitest';

import { parseJSONWithRawNumbers } from '../../src/common/json.ts';
import { decodeOpenAICompletionsResult } from '../../src/openai-completions/result.ts';

test('decodeOpenAICompletionsResult accepts valid envelopes including rawJSON numbers', () => {
  const body = parseJSONWithRawNumbers(
    '{"id":"cmpl_1","object":"text_completion","created":1700000000.0,"model":"gpt-test","choices":[{"index":0.0,"text":"hi","finish_reason":"stop"}],"usage":{"prompt_tokens":3.0,"completion_tokens":2.0,"total_tokens":5.0,"prompt_tokens_details":{"cached_tokens":1.0}}}',
  );
  const decoded = decodeOpenAICompletionsResult(body);
  expect(decoded.ok).toBe(true);
  if (decoded.ok) {
    expect(decoded.value.created).toBe(1700000000);
    expect(decoded.value.choices[0]?.index).toBe(0);
    expect(decoded.value.usage?.prompt_tokens_details?.cached_tokens).toBe(1);
  }
});

test('decodeOpenAICompletionsResult accepts null/omitted optional fields and rejects invalid values', () => {
  const nullableEnvelope = decodeOpenAICompletionsResult({
    id: 'cmpl_null',
    object: 'text_completion',
    created: 1,
    model: 'm',
    system_fingerprint: null,
    choices: [{ index: 0, text: 'hi' }],
    usage: null,
  });
  expect(nullableEnvelope.ok).toBe(true);
  if (nullableEnvelope.ok) {
    expect(nullableEnvelope.value.system_fingerprint).toBeNull();
    expect(nullableEnvelope.value.usage).toBeNull();
    expect(nullableEnvelope.value.choices[0]?.finish_reason).toBeNull();
  }

  const nullableDetails = decodeOpenAICompletionsResult({
    id: 'cmpl_details',
    object: 'text_completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, text: 'hi', finish_reason: null }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, prompt_tokens_details: null },
  });
  expect(nullableDetails.ok).toBe(true);

  const nullableCached = decodeOpenAICompletionsResult({
    id: 'cmpl_cached',
    object: 'text_completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, text: 'hi', finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, prompt_tokens_details: { cached_tokens: null } },
  });
  expect(nullableCached.ok).toBe(true);

  expect(decodeOpenAICompletionsResult({ id: 'cmpl_1', object: 'wrong', created: 1, model: 'm', choices: [] }).ok).toBe(false);
  expect(decodeOpenAICompletionsResult({
    id: 'cmpl_1',
    object: 'text_completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }],
    usage: { prompt_tokens: -1, completion_tokens: 1, total_tokens: 0 },
  }).ok).toBe(false);
});
