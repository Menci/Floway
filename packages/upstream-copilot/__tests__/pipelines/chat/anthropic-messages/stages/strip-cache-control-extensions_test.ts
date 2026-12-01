import { expect, test } from 'vitest';

import { stripCacheControlExtensions } from '../../../../../src/pipelines/chat/anthropic-messages/stages/strip-cache-control-extensions.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const invocation = (payload: AnthropicMessagesPayload): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

const runStrip = (fixture: StageFixture<'anthropicMessages'>) => inspectPipeline(
  'anthropicMessages',
  h => h.space.compose('test.stripCacheControlExtensions', {
    entry: h.entry,
    exit: h.exit,
    stages: [h.verifyCanary, stripCacheControlExtensions, h.injectCanary],
    ending: h.ending,
  }),
  fixture,
);

test('strips scope and ttl from system, tools, and message content blocks while keeping the marker', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    system: [
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'system' } as { type: 'ephemeral' } },
    ],
    tools: [
      { name: 't', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } as { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'q', cache_control: { type: 'ephemeral', scope: 'session' } as { type: 'ephemeral' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'u1', name: 't', input: {}, cache_control: { type: 'ephemeral', ttl: '5m' } as { type: 'ephemeral' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'u1', content: 'ok', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'session' } as { type: 'ephemeral' } },
        ],
      },
    ],
  });

  const ctx = await runStrip(fixture);

  assertEquals(ctx.payload.system, [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
  assertEquals(ctx.payload.tools, [{ name: 't', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }]);
  assertEquals(ctx.payload.messages[0]?.content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
  assertEquals(ctx.payload.messages[1]?.content, [{ type: 'tool_use', id: 'u1', name: 't', input: {}, cache_control: { type: 'ephemeral' } }]);
  assertEquals(ctx.payload.messages[2]?.content, [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok', cache_control: { type: 'ephemeral' } }]);
});

test('preserves non-ephemeral cache_control fields after stripping scope/ttl and deletes cache_control only when empty', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'future',
            cache_control: { type: 'future_or_invalid', ttl: '1h' } as unknown as { type: 'ephemeral' },
          },
          {
            type: 'text',
            text: 'empty-after-strip',
            cache_control: { scope: 'session', ttl: '1h' } as unknown as { type: 'ephemeral' },
          },
        ],
      },
    ],
  });

  const ctx = await runStrip(fixture);
  expect(ctx.payload.messages[0]?.content).toEqual([
    { type: 'text', text: 'future', cache_control: { type: 'future_or_invalid' } },
    { type: 'text', text: 'empty-after-strip' },
  ]);
  const content = ctx.payload.messages[0]?.content;
  if (!Array.isArray(content)) throw new Error('expected array content');
  expect(Object.hasOwn(content[1]!, 'cache_control')).toBe(false);
});
