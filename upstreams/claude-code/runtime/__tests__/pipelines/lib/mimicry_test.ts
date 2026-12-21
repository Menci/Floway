import { parse, validate, version } from 'uuid';
import { describe, expect, test } from 'vitest';

import type {
  AnthropicMessagesClientTool,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import {
  applyClaudeCodeMimicry,
  backfillRequiredFields,
  CLAUDE_CLI_VERSION,
  DEFAULT_TEMPLATE_BLOCK,
  hoistUserSystemToMessages,
  IDENTITY_BLOCK,
  injectBillingBlock,
  injectDefaultTemplate,
  LEAN_TEMPLATE_BLOCK,
  parseMetadataUserID,
  synthesizeMetadataUserId,
} from '@floway-dev/upstream/client-profiles';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

describe('Claude Code mimicry transforms', () => {
  test('keeps injected Lean and identity breakpoints and the last two caller breakpoints', () => {
    const cached = (text: string): AnthropicMessagesTextBlockParam => ({ type: 'text', text, cache_control: { type: 'ephemeral' } });
    const out = injectDefaultTemplate({
      max_tokens: 16,
      system: [IDENTITY_BLOCK],
      messages: [{ role: 'user', content: [cached('a'), cached('b'), cached('c'), cached('d')] }],
    }, 'claude-fable-5-1');
    if (!Array.isArray(out.system)) throw new Error('expected a system array');
    expect(out.system).toEqual([IDENTITY_BLOCK, LEAN_TEMPLATE_BLOCK]);
    const content = out.messages[0]!.content as AnthropicMessagesTextBlockParam[];
    expect(content.map(block => block.cache_control)).toEqual([undefined, undefined, { type: 'ephemeral' }, { type: 'ephemeral' }]);
  });
  test('backfillRequiredFields prefers model.limits.max_output_tokens and fills temperature=1', () => {
    const model = stubUpstreamModel({ endpoints: { anthropicMessages: {} }, limits: { max_output_tokens: 64000 } });
    const out = backfillRequiredFields(
      {
        messages: [{ role: 'user', content: 'hi' }],
      } as Partial<AnthropicMessagesPayload> as AnthropicMessagesPayload,
      model,
    );
    expect(out.max_tokens).toBe(64000);
    expect(out.temperature).toBe(1);
  });

  test('synthesizeMetadataUserId emits deterministic JSON user_id and runs before hoist', async () => {
    const out = synthesizeMetadataUserId({
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello' }],
    }, 'up_test');

    const userId = out.metadata?.user_id;
    if (typeof userId !== 'string') throw new Error('expected user_id to be a string');
    const parsed = parseMetadataUserID(userId);
    if (!parsed?.isNewFormat) throw new Error(`expected new-format user_id, got ${userId}`);
    expect(parsed.accountUuid).toBe('');
    expect(parsed.deviceId).toHaveLength(64);
    expect(parsed.sessionId).toBe('80fb0a05-3393-495f-99f1-686f0c95e983');
    expect(validate(parsed.sessionId)).toBe(true);
    expect(version(parsed.sessionId)).toBe(4);
    expect(parse(parsed.sessionId)[8]! & 0xc0).toBe(0x80);

    // Regression: two conversations sharing a system prompt must derive
    // distinct session IDs because synthesize runs before hoist.
    const model = stubUpstreamModel({ endpoints: { anthropicMessages: {} } });
    const sharedSystem = 'You are a careful research assistant. Always cite sources.';
    const a = await applyClaudeCodeMimicry({
      max_tokens: 1,
      system: sharedSystem,
      messages: [{ role: 'user', content: 'What is the capital of France?' }],
    }, model, 'up_test');
    const b = await applyClaudeCodeMimicry({
      max_tokens: 1,
      system: sharedSystem,
      messages: [{ role: 'user', content: 'Who wrote The Great Gatsby?' }],
    }, model, 'up_test');
    expect(parseMetadataUserID(a.metadata!.user_id!)!.sessionId)
      .not.toBe(parseMetadataUserID(b.metadata!.user_id!)!.sessionId);
  });

  test('hoistUserSystemToMessages folds string system into leading user/assistant pair and drops system', () => {
    const out = hoistUserSystemToMessages({
      max_tokens: 16,
      messages: [{ role: 'user', content: 'real question' }],
      system: 'You are a pirate.',
    });
    expect(out.system).toBeUndefined();
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[System Instructions]\nYou are a pirate.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Understood. I will follow these instructions.' }] },
      { role: 'user', content: 'real question' },
    ]);
  });

  test('injectBillingBlock drops system[0] with pinned CLI version, 3-hex fingerprint, and cch=00000', () => {
    const out = injectBillingBlock({
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello world' }],
    });
    if (!Array.isArray(out.system)) throw new Error('expected system to be an array');
    expect(out.system).toHaveLength(1);
    const [block] = out.system;
    expect(block!.type).toBe('text');
    const fp = block!.text.match(/cc_version=([\d.]+)\.([0-9a-f]{3});/);
    expect(fp?.[1]).toBe(CLAUDE_CLI_VERSION);
    expect(block!.text.endsWith('cch=00000;')).toBe(true);
    expect(block!.text.startsWith('x-anthropic-billing-header: ')).toBe(true);
  });

  test('injectDefaultTemplate respects Anthropic 4-breakpoint cache_control cap', () => {
    const billingBlock: AnthropicMessagesTextBlockParam = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;' };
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
    const cachedUserA: AnthropicMessagesTextBlockParam = {
      citations: null,
      type: 'text',
      text: 'cached turn A',
      cache_control: { type: 'ephemeral' },
    };
    const cachedUserB: AnthropicMessagesTextBlockParam = {
      citations: null,
      type: 'text',
      text: 'cached turn B',
      cache_control: { type: 'ephemeral' },
    };

    const atThree = injectDefaultTemplate({
      max_tokens: 16,
      messages: [{ role: 'user', content: [cachedUserA, { type: 'text', text: 'hi' }] }],
      system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
      tools: [cachedTool],
    });
    expect(Array.isArray(atThree.system) && atThree.system[3]).toEqual(DEFAULT_TEMPLATE_BLOCK);

    const atFour = injectDefaultTemplate({
      max_tokens: 16,
      messages: [{ role: 'user', content: [cachedUserA, cachedUserB, { type: 'text', text: 'hi' }] }],
      system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
      tools: [cachedTool],
    });
    if (!Array.isArray(atFour.system)) throw new Error('expected system array');
    expect(atFour.system[3]!.text).toBe(DEFAULT_TEMPLATE_BLOCK.text);
    expect(atFour.system[3]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(atFour.system[2]!.cache_control).toBeUndefined();
    expect(atFour.tools?.[0]?.cache_control).toBeUndefined();
  });

  test('injectDefaultTemplate upgrades its cache_control TTL to 1h when a downstream message breakpoint uses 1h', () => {
    const billingBlock: AnthropicMessagesTextBlockParam = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;' };
    const out = injectDefaultTemplate({
      max_tokens: 16,
      system: [billingBlock, IDENTITY_BLOCK],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'cached 1h', cache_control: { type: 'ephemeral', ttl: '1h' } }],
        },
      ],
    });
    if (!Array.isArray(out.system)) throw new Error('expected system array');
    expect(out.system[2]).toEqual({
      ...DEFAULT_TEMPLATE_BLOCK,
      cache_control: { type: 'ephemeral', ttl: '1h' },
    });
  });
});
