import { expect, test } from 'vitest';

import { normalizeResponses } from '../../../../../src/pipelines/chat/openai-responses/stages/vendor-normalization.ts';
import { ollamaFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import type { FlagId, UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const baseSpace = ollamaFactsFor<'openaiResponses'>().extend<object, { forwarded: UpstreamPayload<'openaiResponses'> }>();

const runNormalization = async (
  payload: UpstreamPayload<'openaiResponses'>,
  flags: readonly FlagId[],
) => {
  const canary = createResponseCanary(baseSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiResponses'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: { provides: { forwarded: required<UpstreamPayload<'openaiResponses'>>() } },
    async execute(facts) {
      return { forwarded: facts.payload };
    },
  });
  const pipeline = canary.space.compose('test.responses-vendor-normalization', {
    entry: {
      payload: required<UpstreamPayload<'openaiResponses'>>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: { forwarded: required<UpstreamPayload<'openaiResponses'>>() },
    stages: [canary.assert, normalizeResponses, canary.inject],
    ending: terminal,
  });
  const host = createHostScope({ signal: new AbortController().signal, waitUntil() {} });
  const call = host.run(
    asEntry(pipeline),
    { payload, model: stubUpstreamModelSnapshot({ enabledFlags: [...flags] }) },
    { services: createTestUpstreamServices() },
  );
  try {
    return (await call).forwarded;
  } finally {
    host.discard(call);
    host.close();
  }
};

test('rewrites reasoning.effort none for DeepSeek and Qwen and preserves identity otherwise', async () => {
  const basePayload: UpstreamPayload<'openaiResponses'> = {
    model: 'test-model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    reasoning: { effort: 'none' },
  };
  expect(await runNormalization(basePayload, ['vendor-deepseek'])).toEqual({
    model: 'test-model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    thinking: { type: 'disabled' },
  });
  expect(await runNormalization(basePayload, ['vendor-qwen'])).toEqual({
    model: 'test-model',
    input: [{ type: 'message', role: 'user', content: 'hi' }],
    enable_thinking: false,
  });
  expect(await runNormalization(basePayload, [])).toBe(basePayload);

  const highEffort: UpstreamPayload<'openaiResponses'> = { ...basePayload, reasoning: { effort: 'high' } };
  expect(await runNormalization(highEffort, ['vendor-deepseek', 'vendor-qwen'])).toBe(highEffort);
});
