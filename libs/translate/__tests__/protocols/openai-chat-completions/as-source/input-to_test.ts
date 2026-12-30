import { expect, test } from 'vitest';

import { readOpenAIChatCompletionsRequest } from '../../../../src/protocols/openai-chat-completions/as-source/input-to.ts';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';

test('empty reasoning extensions do not enter input IR', () => {
  const message: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant', content: 'answer',
    reasoning: '', reasoning_text: '', reasoning_content: '',
    reasoning_details: [{ type: 'reasoning.summary', summary: '', format: 'unknown', index: 0 }],
  };
  const reading = readOpenAIChatCompletionsRequest({ stream: true, messages: [message] });
  expect(reading.turns[0].toIRInputTurns()).toEqual([{
    kind: 'assistant', items: [{ type: 'message', content: [{ type: 'text', text: 'answer' }] }],
  }]);
});

test('tool messages carrying inline media parts enter input IR as structured tool_result content', () => {
  const reading = readOpenAIChatCompletionsRequest({
    stream: true,
    messages: [
      { role: 'user', content: 'snap' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'snap', arguments: '{}' } }] },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      },
    ],
  });
  expect(reading.turns[2].toIRInputTurns()).toEqual([{
    kind: 'client',
    items: [{
      type: 'tool_result',
      tool_kind: 'function',
      call_id: 'call_1',
      output: [
        { type: 'text', text: 'captured' },
        { type: 'image', image: { source_kind: 'url', url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ],
    }],
  }]);
});
