import { expect, test } from 'vitest';

import { applyTopLevelCacheControl } from '../../../../../src/pipelines/chat/anthropic-messages/stages/apply-top-level-cache-control.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesAssistantInputContentBlock, AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const invocation = (payload: AnthropicMessagesPayload & { cache_control?: { type: 'ephemeral' } }): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

const runApply = (fixture: StageFixture<'anthropicMessages'>) => inspectPipeline(
  'anthropicMessages',
  h => h.space.compose('test.applyTopLevelCacheControl', {
    entry: h.entry,
    exit: h.exit,
    stages: [h.verifyCanary, applyTopLevelCacheControl, h.injectCanary],
    ending: h.ending,
  }),
  fixture,
);

test('ports top-level cache_control onto the last cacheable block and drops the root field', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ],
  });

  const ctx = await runApply(fixture);

  assertEquals((ctx.payload as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(ctx.payload.messages[2]?.content, [{ type: 'text', text: 'second', cache_control: { type: 'ephemeral' } }]);
  assertEquals(ctx.payload.messages[0]?.content, [{ type: 'text', text: 'first' }]);
});

test('respects an explicit cache_control on the last cacheable block', async () => {
  const explicit = { type: 'ephemeral', ttl: '1h' } as const;
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: explicit }] }],
  });

  const ctx = await runApply(fixture);

  assertEquals((ctx.payload as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(ctx.payload.messages[0]?.content, [{ type: 'text', text: 'hi', cache_control: explicit }]);
});

test('treats explicit cache_control: null on the last cacheable block as absent and applies the top-level marker', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: null }] },
    ],
  });

  const ctx = await runApply(fixture);

  expect(ctx.payload).not.toHaveProperty('cache_control');
  expect(ctx.payload.messages[0]?.content).toEqual([
    { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
  ]);
});

test('ports top-level cache_control onto assistant image and tool_result blocks', async () => {
  const imageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } } as unknown as AnthropicMessagesAssistantInputContentBlock;
  const toolResultBlock = { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', cache_control: null } as unknown as AnthropicMessagesAssistantInputContentBlock;

  const withImage = await runApply(invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'assistant', content: [imageBlock] }],
  }));
  expect(withImage.payload.messages[0]?.content).toEqual([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' }, cache_control: { type: 'ephemeral' } },
  ]);

  const withToolResult = await runApply(invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'assistant', content: [toolResultBlock] }],
  }));
  expect(withToolResult.payload.messages[0]?.content).toEqual([
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', cache_control: { type: 'ephemeral' } },
  ]);
});

test('walks past trailing non-cacheable blocks to find the last cacheable one', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ signature: '', type: 'thinking', thinking: 'pondering' }] },
    ],
  });

  const ctx = await runApply(fixture);

  assertEquals((ctx.payload as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(ctx.payload.messages[1]?.content, [{ signature: '', type: 'thinking', thinking: 'pondering' }]);
  assertEquals(ctx.payload.messages[0]?.content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
});
