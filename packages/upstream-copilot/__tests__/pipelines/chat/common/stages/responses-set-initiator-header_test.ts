import { test } from 'vitest';

import { createResponsesSetInitiatorHeader } from '../../../../../src/pipelines/chat/common/stages/responses-set-initiator-header.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const setInitiatorHeader = createResponsesSetInitiatorHeader<'openaiResponses'>(
  'copilot.openaiResponses.setInitiatorHeader',
);

const invocation = (payload: CanonicalOpenAIResponsesPayload): StageFixture<'openaiResponses'> => ({
  payload,
  headers: new Headers(),
  model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }),
});

test('OpenAI Responses initiator is user for a final developer message', async () => {
  const fixture = invocation({
    model: 'gpt-test',
    input: [
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'hello' }],
      },
    ],
  });

  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesInitiator', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInitiatorHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'user');
});

test('OpenAI Responses initiator is agent when the last input item is a function_call_output', async () => {
  const fixture = invocation({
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
  });

  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesInitiator', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInitiatorHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'agent');
});

test('OpenAI Responses initiator is agent when the last input item is an assistant message replay', async () => {
  const fixture = invocation({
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
  });

  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesInitiator', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInitiatorHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'agent');
});
