import { test } from 'vitest';

import { deriveOpenAIChatCompletionsWireHeaders } from '../../../../../src/pipelines/chat/openai-chat-completions/lib/headers.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsToolCall } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals } from '@floway-dev/test-utils';

const toolCall: OpenAIChatCompletionsToolCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'check_job', arguments: '{}' },
};

test('deriveOpenAIChatCompletionsWireHeaders derives x-initiator and copilot-vision-request from final messages', () => {
  const toolHeaders = deriveOpenAIChatCompletionsWireHeaders([
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    { role: 'tool', tool_call_id: 'call_1', content: 'done' },
  ]);
  assertEquals(getHeader(toolHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(toolHeaders, 'copilot-vision-request'), undefined);

  const visionUserHeaders = deriveOpenAIChatCompletionsWireHeaders([
    { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call call_1:' },
        { type: 'image_url', image_url: { url: 'https://example.com/user.png' } },
      ],
    },
  ]);
  assertEquals(getHeader(visionUserHeaders, 'x-initiator'), 'user');
  assertEquals(getHeader(visionUserHeaders, 'copilot-vision-request'), 'true');
});
