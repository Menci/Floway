import { test } from 'vitest';

import { createAnthropicNormalizeBeta } from '../../../../../src/pipelines/chat/common/stages/anthropic-normalize-beta.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const normalizeAnthropicBeta = createAnthropicNormalizeBeta<'anthropicMessages'>('copilot.anthropicMessages.normalizeAnthropicBeta');

const invocation = (
  payload: AnthropicMessagesPayload,
  anthropicBeta: string[] = [],
): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta,
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

const baseBody: AnthropicMessagesPayload = {
  model: 'claude-test',
  max_tokens: 10,
  messages: [{ role: 'user', content: 'hi' }],
};

const runBeta = (fixture: StageFixture<'anthropicMessages'>) => inspectPipeline(
  'anthropicMessages',
  h => h.space.compose('test.anthropicNormalizeBeta', {
    entry: h.entry,
    exit: h.exit,
    stages: [h.verifyCanary, normalizeAnthropicBeta, h.injectCanary],
    ending: h.ending,
  }),
  fixture,
);

test('synthesizes interleaved thinking only when the caller supplied no beta intent', async () => {
  const payload: AnthropicMessagesPayload = { ...baseBody, thinking: { type: 'enabled', budget_tokens: 1024 } };
  const silent = await runBeta(invocation(payload));
  const explicit = await runBeta(invocation(payload, ['context-1m-2025-08-07']));
  assertEquals(silent.anthropicBeta, ['interleaved-thinking-2025-05-14']);
  assertEquals(explicit.anthropicBeta, []);
});

test('pairs context management with its required beta token', async () => {
  const fixture = invocation(
    { ...baseBody, context_management: { edits: [] } },
    ['interleaved-thinking-2025-05-14'],
  );
  const ctx = await runBeta(fixture);
  assertEquals(ctx.anthropicBeta, [
    'interleaved-thinking-2025-05-14',
    'context-management-2025-06-27',
  ]);
});
