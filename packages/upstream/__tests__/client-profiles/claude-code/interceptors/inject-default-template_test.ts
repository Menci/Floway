import { test } from 'vitest';

import { injectDefaultTemplate } from '../../../../src/client-profiles/claude-code/interceptors/inject-default-template.ts';
import { DEFAULT_TEMPLATE_BLOCK, IDENTITY_BLOCK, LEAN_TEMPLATE_BLOCK } from '../../../../src/client-profiles/claude-code/interceptors/system-blocks.ts';
import type { AnthropicMessagesBoundaryCtx } from '../../../../src/client-profiles/claude-code/interceptors/types.ts';
import type { AnthropicMessagesClientTool, AnthropicMessagesPayload, AnthropicMessagesStreamEventEx, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';
import type { UpstreamStreamResult } from '@floway-dev/upstream';

const okEvents = (): Promise<UpstreamStreamResult<AnthropicMessagesStreamEventEx>> =>
  Promise.resolve({ ok: true, events: (async function* () {})(), modelKey: 'test' });

const invocation = (payload: AnthropicMessagesPayload): AnthropicMessagesBoundaryCtx => ({
  payload,
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
  upstreamId: 'up_test',
});

const billingBlock: AnthropicMessagesTextBlockParam = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;' };

test('preserves ephemeral cache_control when caller already holds 3 breakpoints (total 4 = cap)', async () => {
  const cachedTool: AnthropicMessagesClientTool = {
    name: 'lookup',
    input_schema: { type: 'object' },
    cache_control: { type: 'ephemeral' },
  };
  const cachedSystemBlock: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'caller-supplied cached system fragment',
    cache_control: { type: 'ephemeral' },
  };
  const cachedUserBlock: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'cached prior turn',
    cache_control: { type: 'ephemeral' },
  };
  const ctx = invocation({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: [cachedUserBlock, { type: 'text', text: 'hi' }] }],
    system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
    tools: [cachedTool],
  });

  await injectDefaultTemplate(ctx, {}, okEvents);

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 4);
  assertEquals(ctx.payload.system[3], DEFAULT_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[3]!.cache_control, { type: 'ephemeral', ttl: '5m' });
});

test('demotes our cache_control when caller already holds 4 breakpoints (would be 5)', async () => {
  const cachedTool: AnthropicMessagesClientTool = {
    name: 'lookup',
    input_schema: { type: 'object' },
    cache_control: { type: 'ephemeral' },
  };
  const cachedSystemBlock: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'caller-supplied cached system fragment',
    cache_control: { type: 'ephemeral' },
  };
  const cachedUserBlockA: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'cached turn A',
    cache_control: { type: 'ephemeral' },
  };
  const cachedUserBlockB: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'cached turn B',
    cache_control: { type: 'ephemeral' },
  };
  const ctx = invocation({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: [cachedUserBlockA, cachedUserBlockB, { type: 'text', text: 'hi' }] }],
    system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
    tools: [cachedTool],
  });

  await injectDefaultTemplate(ctx, {}, okEvents);

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 4);
  const injected = ctx.payload.system[3]!;
  assertEquals(injected.text, DEFAULT_TEMPLATE_BLOCK.text);
  assertEquals(injected.cache_control, undefined);
});

test('injects Lean template with ephemeral cache_control for Claude 5.x lean models', async () => {
  const ctx = invocation({
    model: 'claude-opus-5-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    system: [billingBlock, IDENTITY_BLOCK],
  });

  await injectDefaultTemplate(ctx, {}, okEvents);

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 3);
  assertEquals(ctx.payload.system[2], LEAN_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[2]!.cache_control, { type: 'ephemeral', ttl: '5m' });
});

test('demotes Lean template cache_control when caller already holds 4 breakpoints', async () => {
  const cachedBlock: AnthropicMessagesTextBlockParam = {
    type: 'text',
    text: 'cached',
    cache_control: { type: 'ephemeral' },
  };
  const ctx = invocation({
    model: 'claude-fable-5-1',
    max_tokens: 16,
    messages: [{ role: 'user', content: [cachedBlock, cachedBlock, cachedBlock, cachedBlock] }],
    system: [billingBlock, IDENTITY_BLOCK],
  });

  await injectDefaultTemplate(ctx, {}, okEvents);

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 3);
  assertEquals(ctx.payload.system[2]!.text, LEAN_TEMPLATE_BLOCK.text);
  assertEquals(ctx.payload.system[2]!.cache_control, undefined);
});
