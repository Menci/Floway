import { test } from 'vitest';

import { createNormalizeAnthropicBetaStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/normalize-anthropic-beta.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

const normalizeAnthropicBetaStage = createNormalizeAnthropicBetaStage('anthropicMessages');

const baseBody: AnthropicMessagesPayload = {
  model: 'claude-test',
  max_tokens: 10,
  messages: [{ role: 'user', content: 'hi' }],
};

test('synthesizes interleaved thinking only when the caller supplied no beta intent', async () => {
  const body: AnthropicMessagesPayload = { ...baseBody, thinking: { type: 'enabled', budget_tokens: 1024 } };
  const silent = await runCopilotStage({
    op: 'anthropicMessages',
    stage: normalizeAnthropicBetaStage,
    payload: { body, anthropicBeta: [] },
  });
  const explicit = await runCopilotStage({
    op: 'anthropicMessages',
    stage: normalizeAnthropicBetaStage,
    payload: { body, anthropicBeta: ['context-1m-2025-08-07'] },
  });

  assertEquals(silent.forwardedPayload.anthropicBeta, ['interleaved-thinking-2025-05-14']);
  assertEquals(explicit.forwardedPayload.anthropicBeta, []);
});

test('pairs context management with its required beta token', async () => {
  const body = { ...baseBody, context_management: { edits: [] } } as AnthropicMessagesPayload;
  const { forwardedPayload } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: normalizeAnthropicBetaStage,
    payload: { body, anthropicBeta: ['interleaved-thinking-2025-05-14'] },
  });

  assertEquals(forwardedPayload.anthropicBeta, [
    'interleaved-thinking-2025-05-14',
    'context-management-2025-06-27',
  ]);
});
