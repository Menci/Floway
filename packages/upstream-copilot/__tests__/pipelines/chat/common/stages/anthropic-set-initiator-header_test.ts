import { test } from 'vitest';

import { createAnthropicSetInitiatorHeader } from '../../../../../src/pipelines/chat/common/stages/anthropic-set-initiator-header.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const setInitiatorHeader = createAnthropicSetInitiatorHeader<'anthropicMessages'>('copilot.anthropicMessages.setInitiatorHeader');

const invocation = (payload: AnthropicMessagesPayload): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

test('Anthropic Messages initiator is user when the last user turn mixes text and tool_result', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
          { type: 'text', text: 'follow-up question' },
        ],
      },
    ],
  });

  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.anthropicInitiator', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInitiatorHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'user');
});

test('Anthropic Messages initiator is agent when the last user turn is entirely tool_result blocks', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
        ],
      },
    ],
  });

  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.anthropicInitiator', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInitiatorHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'agent');
});
