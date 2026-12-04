import { test } from 'vitest';

import { setVisionHeaderStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/set-vision-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

test('OpenAI Chat Completions vision header set when an image_url content part is present', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: setVisionHeaderStage,
    payload: {
      model: 'gpt-test',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'copilot-vision-request'), 'true');
});
