import { test } from 'vitest';

import { handleSpeedFastStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/handle-speed-fast.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

test('handleSpeedFastStage strips speed=standard (semantically equivalent to omitted)', async () => {
  const { forwardedPayload } = await runCopilotStage({
    op: 'anthropicMessages',
    stage: handleSpeedFastStage,
    payload: {
      body: {
        model: 'claude-opus-4.6-fast',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 128,
        speed: 'standard' as AnthropicMessagesPayload['speed'],
      },
      anthropicBeta: [],
    },
  });

  assertEquals('speed' in forwardedPayload.body, false);
});
