import { test } from 'vitest';

import { injectDefaultTemplate } from '../../../../src/client-profiles/claude-code/interceptors/inject-default-template.ts';
import { injectIdentityBlock } from '../../../../src/client-profiles/claude-code/interceptors/inject-identity-block.ts';
import { DEFAULT_TEMPLATE_BLOCK, IDENTITY_BLOCK, LEAN_TEMPLATE_BLOCK } from '../../../../src/client-profiles/claude-code/interceptors/system-blocks.ts';
import type { AnthropicMessagesBoundaryCtx } from '../../../../src/client-profiles/claude-code/interceptors/types.ts';
import type { AnthropicMessagesClientTool, AnthropicMessagesPayload, AnthropicMessagesStreamEventEx, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';
import type { UpstreamStreamResult } from '@floway-dev/upstream';

const okEvents = (): Promise<UpstreamStreamResult<AnthropicMessagesStreamEventEx>> =>
  Promise.resolve({ ok: true, events: (async function* () {})(), modelKey: 'test' });

const invocation = (
  payload: AnthropicMessagesPayload,
  opts: { upstreamModelId?: string; rawModelId?: string } = {},
): AnthropicMessagesBoundaryCtx => ({
  payload,
  model: stubUpstreamModel({
    id: payload.model,
    upstreamModelId: opts.upstreamModelId ?? payload.model,
    endpoints: { anthropicMessages: {} },
  }),
  ...(opts.rawModelId !== undefined ? { rawModelId: opts.rawModelId } : {}),
  upstreamId: 'up_test',
});

const billingBlock: AnthropicMessagesTextBlockParam = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.333.abc;' };

test('keeps all caller breakpoints when caller holds <= 2 breakpoints (total 4 = cap)', async () => {
  const cachedTool: AnthropicMessagesClientTool = {
    name: 'lookup',
    input_schema: { type: 'object' },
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
    system: [billingBlock],
    tools: [cachedTool],
  });

  await injectIdentityBlock(ctx, {}, () => injectDefaultTemplate(ctx, {}, okEvents));

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 3);
  assertEquals(ctx.payload.system[0]!.cache_control, undefined);
  assertEquals(ctx.payload.system[1]!.cache_control, { type: 'ephemeral' });
  assertEquals(ctx.payload.system[2], DEFAULT_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[2]!.cache_control, { type: 'ephemeral' });
  assertEquals((ctx.payload.tools![0] as AnthropicMessagesClientTool).cache_control, { type: 'ephemeral' });
  const msgContent = ctx.payload.messages[0]!.content as AnthropicMessagesTextBlockParam[];
  assertEquals(msgContent[0]!.cache_control, { type: 'ephemeral' });
});

test('keeps caller last 2 breakpoints when caller holds 3 breakpoints (drops earliest in tools)', async () => {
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
  assertEquals(ctx.payload.system[1]!.cache_control, { type: 'ephemeral' });
  assertEquals(ctx.payload.system[2]!.cache_control, { type: 'ephemeral' });
  assertEquals(ctx.payload.system[3], DEFAULT_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[3]!.cache_control, { type: 'ephemeral' });
  assertEquals((ctx.payload.tools![0] as AnthropicMessagesClientTool).cache_control, undefined);
  const msgContent = ctx.payload.messages[0]!.content as AnthropicMessagesTextBlockParam[];
  assertEquals(msgContent[0]!.cache_control, { type: 'ephemeral' });
});

test('keeps caller last 2 breakpoints when caller holds 4 breakpoints (drops earliest 2)', async () => {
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
  assertEquals(ctx.payload.system[1]!.cache_control, { type: 'ephemeral' });
  assertEquals(ctx.payload.system[2]!.cache_control, undefined);
  assertEquals(ctx.payload.system[3], DEFAULT_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[3]!.cache_control, { type: 'ephemeral' });
  assertEquals((ctx.payload.tools![0] as AnthropicMessagesClientTool).cache_control, undefined);
  const msgContent = ctx.payload.messages[0]!.content as AnthropicMessagesTextBlockParam[];
  assertEquals(msgContent[0]!.cache_control, { type: 'ephemeral' });
  assertEquals(msgContent[1]!.cache_control, { type: 'ephemeral' });
});

test('injects cached identity + Lean template and retains last 2 message breakpoints for Claude 5.x lean models', async () => {
  const blockA: AnthropicMessagesTextBlockParam = { type: 'text', text: 'turn A', cache_control: { type: 'ephemeral' } };
  const blockB: AnthropicMessagesTextBlockParam = { type: 'text', text: 'turn B', cache_control: { type: 'ephemeral' } };
  const blockC: AnthropicMessagesTextBlockParam = { type: 'text', text: 'turn C', cache_control: { type: 'ephemeral' } };
  const blockD: AnthropicMessagesTextBlockParam = { type: 'text', text: 'turn D', cache_control: { type: 'ephemeral' } };
  const ctx = invocation({
    model: 'claude-fable-5-1',
    max_tokens: 16,
    messages: [{ role: 'user', content: [blockA, blockB, blockC, blockD] }],
    system: [billingBlock],
  });

  await injectIdentityBlock(ctx, {}, () => injectDefaultTemplate(ctx, {}, okEvents));

  if (!Array.isArray(ctx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(ctx.payload.system.length, 3);
  assertEquals(ctx.payload.system[0]!.cache_control, undefined);
  assertEquals(ctx.payload.system[1], IDENTITY_BLOCK);
  assertEquals(ctx.payload.system[1]!.cache_control, { type: 'ephemeral' });
  assertEquals(ctx.payload.system[2], LEAN_TEMPLATE_BLOCK);
  assertEquals(ctx.payload.system[2]!.cache_control, { type: 'ephemeral' });
  const msgContent = ctx.payload.messages[0]!.content as AnthropicMessagesTextBlockParam[];
  assertEquals(msgContent[0]!.cache_control, undefined);
  assertEquals(msgContent[1]!.cache_control, undefined);
  assertEquals(msgContent[2]!.cache_control, { type: 'ephemeral' });
  assertEquals(msgContent[3]!.cache_control, { type: 'ephemeral' });
});

test('picks template using upstreamModelId / rawModelId rather than public model alias', async () => {
  const aliasCtx = invocation(
    {
      model: 'my-claude-alias',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      system: [billingBlock],
    },
    { upstreamModelId: 'claude-opus-5-5' },
  );

  await injectIdentityBlock(aliasCtx, {}, () => injectDefaultTemplate(aliasCtx, {}, okEvents));
  if (!Array.isArray(aliasCtx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(aliasCtx.payload.system[2], LEAN_TEMPLATE_BLOCK);

  const rawOverrideCtx = invocation(
    {
      model: 'claude-opus-5-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      system: [billingBlock],
    },
    { upstreamModelId: 'claude-opus-5-5', rawModelId: 'claude-sonnet-4-5-20250929' },
  );

  await injectIdentityBlock(rawOverrideCtx, {}, () => injectDefaultTemplate(rawOverrideCtx, {}, okEvents));
  if (!Array.isArray(rawOverrideCtx.payload.system)) throw new Error('expected system to be an array');
  assertEquals(rawOverrideCtx.payload.system[2], DEFAULT_TEMPLATE_BLOCK);
});
