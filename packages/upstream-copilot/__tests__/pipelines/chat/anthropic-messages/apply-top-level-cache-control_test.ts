import { test } from 'vitest';

import { applyTopLevelCacheControlStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/apply-top-level-cache-control.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

const run = (body: AnthropicMessagesPayload & { cache_control?: { type: 'ephemeral' } }) =>
  runCopilotStage({
    op: 'anthropicMessages',
    stage: applyTopLevelCacheControlStage,
    payload: { body, anthropicBeta: [] },
  });

test('ports top-level cache_control onto the last cacheable block and drops the root field', async () => {
  const { forwardedPayload } = await run({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  });

  assertEquals((forwardedPayload.body as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(forwardedPayload.body.messages[2].content, [{ type: 'text', text: 'second', cache_control: { type: 'ephemeral' } }]);
  assertEquals(forwardedPayload.body.messages[0].content, [{ type: 'text', text: 'first' }]);
});

test('respects an explicit cache_control on the last cacheable block', async () => {
  const explicit = { type: 'ephemeral', ttl: '1h' } as { type: 'ephemeral' };
  const { forwardedPayload } = await run({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: explicit }] }],
  });

  assertEquals((forwardedPayload.body as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(forwardedPayload.body.messages[0].content, [{ type: 'text', text: 'hi', cache_control: explicit }]);
});

test('walks past trailing non-cacheable blocks to find the last cacheable one', async () => {
  const { forwardedPayload } = await run({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ signature: '', type: 'thinking', thinking: 'pondering' }] },
    ],
  });

  assertEquals((forwardedPayload.body as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(forwardedPayload.body.messages[1].content, [{ signature: '', type: 'thinking', thinking: 'pondering' }]);
  assertEquals(forwardedPayload.body.messages[0].content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
});
