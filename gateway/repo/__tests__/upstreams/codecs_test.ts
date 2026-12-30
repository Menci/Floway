import { expect, test } from 'vitest';

import {
  decodeUpstreamModel,
  encodeUpstreamModel,
} from '../../src/upstreams/codecs.ts';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

test('stored model codec round-trips a decision target and typed options', () => {
  const model: UpstreamModel = {
    id: 'decision-1',
    upstreamModelId: 'decision-1',
    kind: 'decision',
    limits: {},
    endpoints: { decision: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    options: stubUpstreamOptions({ openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false' }),
    decisionTarget: { protocol: 'typesafe-systemone', path: '/providers/microsoft/v1/systemone' },
  };
  expect(decodeUpstreamModel(encodeUpstreamModel(model), 'up_azure')).toEqual(model);
});

test('encodeUpstreamModel is byte-deterministic across property/option orders and preserves own __proto__ keys', () => {
  const protoDataA = Object.fromEntries([
    ['__proto__', { nestedZ: 1, nestedA: 2 }],
    ['omitted', undefined],
    ['zeta', true],
    ['alpha', 42],
  ]);
  const protoDataB = Object.fromEntries([
    ['alpha', 42],
    ['zeta', true],
    ['__proto__', { nestedA: 2, nestedZ: 1 }],
  ]);

  const optionsA = stubUpstreamOptions({
    openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
    stripPromptCacheKey: true,
  });
  const optionsB = Object.fromEntries(Object.entries(optionsA).reverse()) as typeof optionsA;

  const modelA: UpstreamModel = {
    id: 'gpt-5',
    upstreamModelId: 'gpt-5-wire',
    kind: 'generation',
    limits: { max_output_tokens: 16_384, max_context_window_tokens: 128_000 },
    endpoints: { openaiResponses: {}, openaiChatCompletions: {} },
    generation: {
      modalities: { output: ['text'], input: ['text', 'image'] },
      reasoning: { effort: { default: 'medium', supported: ['low', 'medium', 'high'] } },
    },
    opaqueBlobCompatibilityScope: { key: 'shared', bindToUpstream: false },
    options: optionsA,
    optionOverrides: { openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled', stripPromptCacheKey: true },
    upstreamData: protoDataA,
  };

  const modelB: UpstreamModel = {
    upstreamData: protoDataB,
    optionOverrides: { stripPromptCacheKey: true, openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled' },
    options: optionsB,
    opaqueBlobCompatibilityScope: { bindToUpstream: false, key: 'shared' },
    generation: {
      reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' } },
      modalities: { input: ['text', 'image'], output: ['text'] },
    },
    endpoints: { openaiChatCompletions: {}, openaiResponses: {} },
    limits: { max_context_window_tokens: 128_000, max_output_tokens: 16_384 },
    kind: 'generation',
    upstreamModelId: 'gpt-5-wire',
    id: 'gpt-5',
  };

  const encodedA = encodeUpstreamModel(modelA);
  const encodedB = encodeUpstreamModel(modelB);
  expect(encodedA).toBe(encodedB);

  const decoded = decodeUpstreamModel(encodedA, 'up_test');
  expect(decoded.options).toEqual(optionsA);
  expect(decoded.optionOverrides).toEqual({ openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled', stripPromptCacheKey: true });
  const upstreamData = decoded.upstreamData as Record<string, unknown>;
  expect(Object.hasOwn(upstreamData, '__proto__')).toBe(true);
  expect(upstreamData['__proto__']).toEqual({ nestedA: 2, nestedZ: 1 });
  expect(upstreamData.alpha).toBe(42);
});
