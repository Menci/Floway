import { test } from 'vitest';

import { createSetInitiatorHeaderStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/set-initiator-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

const run = (body: AnthropicMessagesPayload) =>
  runCopilotStage({
    op: 'anthropicMessages',
    stage: createSetInitiatorHeaderStage('anthropicMessages'),
    payload: { body, anthropicBeta: [] },
  });

test('Anthropic Messages initiator is user when the last user turn mixes text and tool_result', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
          { type: 'text', text: 'follow-up question' },
        ],
      },
    ],
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'user');
});

test('Anthropic Messages initiator is agent when the last user turn is entirely tool_result blocks', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
        ],
      },
    ],
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
});
