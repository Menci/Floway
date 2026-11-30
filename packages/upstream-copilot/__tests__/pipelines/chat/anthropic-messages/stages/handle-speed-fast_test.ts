import { test } from 'vitest';

import { handleSpeedFast } from '../../../../../src/pipelines/chat/anthropic-messages/stages/handle-speed-fast.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const makeCtx = (speed?: AnthropicMessagesPayload['speed']): StageFixture<'anthropicMessages'> => ({
  payload: {
    model: 'claude-opus-4.6-fast',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 128,
    ...(speed !== undefined ? { speed } : {}),
  },
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

test('handleSpeedFast strips speed=standard (semantically equivalent to omitted)', async () => {
  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.handleSpeedFast', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, handleSpeedFast, h.injectCanary],
      ending: h.ending,
    }),
    makeCtx('standard'),
    ({ stream }) => ({ kind: 'stream', stream: stream([]) }),
  );

  assertEquals('speed' in ctx.payload, false);
});
