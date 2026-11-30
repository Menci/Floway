import { test } from 'vitest';

import { createAnthropicSetVisionHeader } from '../../../../../src/pipelines/chat/common/stages/anthropic-set-vision-header.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const setVisionHeader = createAnthropicSetVisionHeader<'anthropicMessages'>('copilot.anthropicMessages.setVisionHeader');

const invocation = (payload: AnthropicMessagesPayload): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

test('Anthropic Messages vision header set when an image is nested inside tool_result.content', async () => {
  const fixture = invocation({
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
  });

  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.anthropicVision', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setVisionHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('copilot-vision-request'), 'true');
});
