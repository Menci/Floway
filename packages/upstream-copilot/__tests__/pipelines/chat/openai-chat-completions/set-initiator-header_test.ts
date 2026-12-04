import { test } from 'vitest';

import { setInitiatorHeaderStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/set-initiator-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

test('OpenAI Chat Completions initiator is agent when the last message is a tool result', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: setInitiatorHeaderStage,
    payload: {
      model: 'gpt-test',
      messages: [
        { role: 'user', content: 'do the thing' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'do_thing', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'done' },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
});

test('OpenAI Chat Completions initiator follows the final user role for a lifted-image-shaped message', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: setInitiatorHeaderStage,
    payload: {
      model: 'gpt-test',
      messages: [
        { role: 'tool', tool_call_id: 'call_1', content: 'done' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Image output from tool call call_1:' },
            { type: 'image_url', image_url: { url: 'https://example.com/user.png' } },
          ],
        },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'user');
});
