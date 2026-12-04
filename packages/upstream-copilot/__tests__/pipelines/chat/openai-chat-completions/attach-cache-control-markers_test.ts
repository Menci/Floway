import { test } from 'vitest';

import {
  attachCacheControlMarkersStage,
  type CopilotCacheableMessage,
} from '../../../../src/pipelines/chat/openai-chat-completions/stages/attach-cache-control-markers.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals } from '@floway-dev/test-utils';

const markedIndexes = (messages: readonly OpenAIChatCompletionsMessage[]): number[] =>
  messages.flatMap((m, i) => ((m as CopilotCacheableMessage).copilot_cache_control ? [i] : []));

test('OpenAI Chat Completions cache markers attach to first two systems and last two non-systems', async () => {
  const { forwardedPayload } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: attachCacheControlMarkersStage,
    payload: {
      model: 'gpt-test',
      messages: [
        { role: 'system', content: 'system A' },
        { role: 'system', content: 'system B' },
        { role: 'user', content: 'user 1' },
        { role: 'assistant', content: 'assistant 1' },
        { role: 'user', content: 'user 2' },
        { role: 'assistant', content: 'assistant 2' },
      ],
    },
  });

  assertEquals(markedIndexes(forwardedPayload.messages), [0, 1, 4, 5]);
  for (const index of [0, 1, 4, 5]) {
    assertEquals((forwardedPayload.messages[index] as CopilotCacheableMessage).copilot_cache_control, { type: 'ephemeral' });
  }
});

test('OpenAI Chat Completions cache markers skip empty string content', async () => {
  const { forwardedPayload } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: attachCacheControlMarkersStage,
    payload: {
      model: 'gpt-test',
      messages: [
        { role: 'system', content: '' },
        { role: 'user', content: '' },
      ],
    },
  });

  assertEquals(markedIndexes(forwardedPayload.messages), []);
});
