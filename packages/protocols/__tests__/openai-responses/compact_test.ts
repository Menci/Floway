import { test } from 'vitest';

import { type CanonicalOpenAIResponsesCompactPayload, toCompactPayloadShape } from '../../src/openai-responses/compact.ts';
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

test('toCompactPayloadShape accepts CanonicalOpenAIResponsesCompactPayload with nullable prompt_cache_options', () => {
  const payload: Omit<CanonicalOpenAIResponsesCompactPayload, 'model'> = {
    input: [{ type: 'message', role: 'user', content: 'compact me' }],
    prompt_cache_options: null,
    store: false,
  };
  assertEquals(toCompactPayloadShape(payload), {
    input: [{ type: 'message', role: 'user', content: 'compact me' }],
    prompt_cache_options: null,
  });
});
