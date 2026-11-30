import { expect, test } from 'vitest';

import { renameOutputCap } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/rename-output-cap.ts';
import { ollamaFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import type { UpstreamPayload } from '@floway-dev/upstream';

const baseSpace = ollamaFactsFor<'openaiChatCompletions'>().extend<object, { forwarded: UpstreamPayload<'openaiChatCompletions'> }>();

const runRenameOutputCap = async (payload: UpstreamPayload<'openaiChatCompletions'>) => {
  const canary = createResponseCanary(baseSpace);
  const capture = canary.space.defineStage({
    name: 'test.capture',
    request: { needs: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() } },
    return: { provides: { forwarded: required<UpstreamPayload<'openaiChatCompletions'>>() } },
    async execute(facts) {
      return { forwarded: facts.payload };
    },
  });
  const pipeline = canary.space.compose('test.rename-output-cap', {
    entry: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
    exit: { forwarded: required<UpstreamPayload<'openaiChatCompletions'>>() },
    stages: [canary.assert, renameOutputCap, canary.inject],
    ending: capture,
  });
  const host = createHostScope({ signal: new AbortController().signal, waitUntil() {} });
  const call = host.run(asEntry(pipeline), { payload }, { services: createTestUpstreamServices() });
  try {
    return (await call).forwarded;
  } finally {
    host.discard(call);
    host.close();
  }
};

test.each([
  { limits: { max_completion_tokens: 0 }, expected: { max_tokens: 0 } },
  { limits: { max_completion_tokens: 321 }, expected: { max_tokens: 321 } },
  { limits: { max_tokens: null, max_completion_tokens: 128000 }, expected: { max_tokens: null, max_completion_tokens: 128000 } },
  { limits: { max_tokens: 64, max_completion_tokens: 128 }, expected: { max_tokens: 64, max_completion_tokens: 128 } },
])('maps max_completion_tokens onto max_tokens according to Ollama precedence for $limits', async ({ limits, expected }) => {
  const input: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'gpt-oss:120b',
    messages: [{ role: 'user', content: 'hi' }],
    ...limits,
  };
  const forwarded = await runRenameOutputCap(input);
  expect(forwarded).toEqual({
    model: 'gpt-oss:120b',
    messages: [{ role: 'user', content: 'hi' }],
    ...expected,
  });
  expect(input.max_completion_tokens).toBe(limits.max_completion_tokens);
});

test('preserves payload reference identity when no rename applies', async () => {
  const input: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'gpt-oss:120b',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 100,
  };
  const forwarded = await runRenameOutputCap(input);
  expect(forwarded).toBe(input);
});
