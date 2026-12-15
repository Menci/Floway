import { test } from 'vitest';

import { geminiGenerateContentUsageOptions } from '../../../../../src/pipelines/chat/gemini-generate-content/lib/usage.ts';
import { makeTestCandidate } from '../../../common/test-fixtures.ts';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import { assertEquals } from '@floway-dev/test-utils';

const { upstream, model } = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'gemini-2.5-pro' } });
const identity = { model: model.id, upstream: upstream.id, pricing: null };

const collectUsage = (event: GeminiGenerateContentStreamEvent) => {
  const accumulator = geminiGenerateContentUsageOptions.createStreamAccumulator!({
    upstream,
    model,
    identity,
    head: { status: 200, headers: [] },
  });
  accumulator.observe(event);
  return accumulator.finish({ completedNormally: false, aborted: false, panicked: false });
};

test('bills prompt plus tool-use prompt as input and candidates plus thoughts as output', () => {
  // Gemini's total is the sum of all four buckets, tool-use results are billed
  // as input, and candidates exclude thoughts.
  // https://ai.google.dev/api/generate-content#UsageMetadata
  assertEquals(
    collectUsage({
      candidates: [],
      usageMetadata: {
        promptTokenCount: 500,
        toolUsePromptTokenCount: 300,
        candidatesTokenCount: 120,
        thoughtsTokenCount: 10,
        totalTokenCount: 930,
      },
    }),
    [{ identity, quantities: { input_tokens: '800', output_tokens: '130' } }],
  );
});

test('reads usage off stream chunks and ignores error events', () => {
  const chunk = { candidates: [], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } } satisfies GeminiGenerateContentStreamEvent;
  const nullErrorChunk = { error: null, candidates: [], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } } as unknown as GeminiGenerateContentStreamEvent;
  assertEquals(collectUsage(chunk), [{ identity, quantities: { input_tokens: '3', output_tokens: '4' } }]);
  assertEquals(collectUsage(nullErrorChunk), [{ identity, quantities: { input_tokens: '3', output_tokens: '4' } }]);
  assertEquals(collectUsage({ error: { code: 500, message: 'x', status: 'INTERNAL' } }), []);
  assertEquals(collectUsage({ candidates: [] }), []);
});

test('splits IMAGE modality details into disjoint input_image and output_image buckets alongside thoughts and cache', () => {
  assertEquals(
    collectUsage({
      candidates: [],
      usageMetadata: {
        promptTokenCount: 1131,
        cachedContentTokenCount: 120,
        candidatesTokenCount: 747,
        thoughtsTokenCount: 50,
        totalTokenCount: 1928,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 11 },
          { modality: 'IMAGE', tokenCount: 1120 },
        ],
        cacheTokensDetails: [
          { modality: 'IMAGE', tokenCount: 120 },
        ],
        candidatesTokensDetails: [
          { modality: 'IMAGE', tokenCount: 747 },
        ],
      },
    }),
    [{
      identity,
      quantities: {
        input_tokens: '11',
        input_image_tokens: '1000',
        input_cache_read_tokens: '120',
        output_tokens: '50',
        output_image_tokens: '747',
      },
    }],
  );
});
