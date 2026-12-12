import { test } from 'vitest';

import { deriveOpenAIResponsesWireHeaders } from '../../../../../src/pipelines/chat/openai-responses/lib/headers.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

test('deriveOpenAIResponsesWireHeaders derives x-initiator and copilot-vision-request across message and tool outputs', () => {
  const devHeaders = deriveOpenAIResponsesWireHeaders([{
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: 'hello' }],
  }]);
  assertEquals(getHeader(devHeaders, 'x-initiator'), 'user');
  assertEquals(getHeader(devHeaders, 'copilot-vision-request'), undefined);

  const fnOutputHeaders = deriveOpenAIResponsesWireHeaders([{
    type: 'function_call_output',
    call_id: 'call_1',
    output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }],
  }]);
  assertEquals(getHeader(fnOutputHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(fnOutputHeaders, 'copilot-vision-request'), 'true');

  const assistantHeaders = deriveOpenAIResponsesWireHeaders([{
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'previous answer' }],
  }]);
  assertEquals(getHeader(assistantHeaders, 'x-initiator'), 'agent');
});
