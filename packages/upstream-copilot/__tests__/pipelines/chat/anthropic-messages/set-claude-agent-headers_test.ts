import { test } from 'vitest';

import { setClaudeAgentHeadersStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/set-claude-agent-headers.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { hasHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const baseBody = (userId: string | undefined, model = 'claude-test'): AnthropicMessagesPayload => ({
  model,
  max_tokens: 10,
  messages: [{ role: 'user', content: 'hi' }],
  ...(userId !== undefined ? { metadata: { user_id: userId } } : {}),
});

test('Claude agent headers absent when session_id is missing', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: setClaudeAgentHeadersStage,
    payload: { body: baseBody(JSON.stringify({ device_id: 'dev-1' })), anthropicBeta: [] },
    model: stubUpstreamModel({ id: 'claude-test' }),
  });

  assertEquals(hasHeader(forwardedHeaders, 'user-agent'), false);
  assertEquals(hasHeader(forwardedHeaders, 'copilot-integration-id'), false);
});

test('Claude agent headers skipped on claude-opus-4-8 even with full fingerprint', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: setClaudeAgentHeadersStage,
    payload: { body: baseBody(JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }), 'claude-opus-4-8'), anthropicBeta: [] },
    model: stubUpstreamModel({ id: 'claude-opus-4-8' }),
  });

  assertEquals(hasHeader(forwardedHeaders, 'user-agent'), false);
  assertEquals(hasHeader(forwardedHeaders, 'openai-intent'), false);
  assertEquals(hasHeader(forwardedHeaders, 'x-interaction-type'), false);
  assertEquals(hasHeader(forwardedHeaders, 'copilot-integration-id'), false);
});
