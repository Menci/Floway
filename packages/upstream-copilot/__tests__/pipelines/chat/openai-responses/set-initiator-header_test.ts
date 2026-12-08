import { test } from 'vitest';

import { createSetInitiatorHeaderStage } from '../../../../src/pipelines/chat/openai-responses/stages/set-initiator-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

const setInitiatorHeaderStage = createSetInitiatorHeaderStage('openaiResponses');

test('OpenAI Responses initiator is user for a final developer message', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiResponses',
    stage: setInitiatorHeaderStage,
    payload: {
      model: 'gpt-test',
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'user');
});

test('OpenAI Responses initiator is agent when the last input item is a function_call_output', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiResponses',
    stage: setInitiatorHeaderStage,
    payload: {
      model: 'gpt-test',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'do the thing' }],
        },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'do_thing',
          arguments: '{}',
          status: 'completed',
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'done',
        },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
});

test('OpenAI Responses initiator is agent when the last input item is an assistant message replay', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiResponses',
    stage: setInitiatorHeaderStage,
    payload: {
      model: 'gpt-test',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hi' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'previous answer' }],
        },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
});
