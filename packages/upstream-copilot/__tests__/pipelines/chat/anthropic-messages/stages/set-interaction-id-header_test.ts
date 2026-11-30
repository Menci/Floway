import { test } from 'vitest';

import { setInteractionIdHeader } from '../../../../../src/pipelines/chat/anthropic-messages/stages/set-interaction-id-header.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const invocation = (payload: AnthropicMessagesPayload): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

const payloadWith = (userId: string | undefined): AnthropicMessagesPayload => ({
  model: 'claude-test',
  max_tokens: 10,
  messages: [{ role: 'user', content: 'hi' }],
  ...(userId !== undefined ? { metadata: { user_id: userId } } : {}),
});

const SESS_ALONE_UUID = '19be0c9e-9a65-43eb-be80-efb2770d4510';

test('Interaction-id forwarded as a SHA-256 UUID even when only the sessionId half is parseable', async () => {
  const fixture = invocation(payloadWith(JSON.stringify({ session_id: 'sess-alone' })));

  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.setInteractionIdHeader', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, setInteractionIdHeader, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-interaction-id'), SESS_ALONE_UUID);
});
