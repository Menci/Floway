import { test } from 'vitest';

import { createResponsesSetVisionHeader } from '../../../../../src/pipelines/chat/common/stages/responses-set-vision-header.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputContent,
  OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const setVisionHeader = createResponsesSetVisionHeader<'openaiResponses'>(
  'copilot.openaiResponses.setVisionHeader',
);

const invocation = (payload: CanonicalOpenAIResponsesPayload): StageFixture<'openaiResponses'> => ({
  payload,
  headers: new Headers(),
  model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }),
});

const contentContainers = {
  message: (content: OpenAIResponsesInputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'message', role: 'user', content }),
  function_output: (output: OpenAIResponsesToolOutputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'function_call_output', call_id: 'call_function', output }),
};

test.each(Object.entries(contentContainers))('OpenAI Responses vision header detects images in %s', async (_name, wrap) => {
  const fixture = invocation({
    model: 'gpt-test',
    input: [wrap([
      { type: 'input_text', text: 'look at this' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
    ])],
  });

  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesVision', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setVisionHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('copilot-vision-request'), 'true');
});
