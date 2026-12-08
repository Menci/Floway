import { test } from 'vitest';

import { createSetVisionHeaderStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/set-vision-header.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

test('Anthropic Messages vision header set when an image is nested inside tool_result.content', async () => {
  const { forwardedHeaders } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: createSetVisionHeaderStage('anthropicMessages'),
    payload: {
      body: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_image',
                content: [
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
                ],
              },
            ],
          },
        ],
      },
      anthropicBeta: [],
    },
  });

  assertEquals(getHeader(forwardedHeaders, 'copilot-vision-request'), 'true');
});
