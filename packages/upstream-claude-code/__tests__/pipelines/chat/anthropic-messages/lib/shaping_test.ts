import { parse, validate, version } from 'uuid';
import { describe, expect, test } from 'vitest';

import { parseMetadataUserID } from '../../../../../src/detection.ts';
import { CLAUDE_CLI_VERSION } from '../../../../../src/headers.ts';
import {
  backfillRequiredFields,
  hoistUserSystemToMessages,
  injectDefaultTemplateBlock,
  shapeUnshapedClaudeCodeBody,
  synthesizeMetadataUserId,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/shaping.ts';
import {
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  IDENTITY_BLOCK,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/system-blocks.ts';
import type {
  AnthropicMessagesClientTool,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const defaultModel = stubUpstreamModel({ endpoints: { anthropicMessages: {} } });

describe('computeCcVersionFingerprint', () => {
  test('matches the known vector for a long first-user text', () => {
    const body: AnthropicMessagesPayload = {
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hello world this is a test prompt' }],
    };
    expect(computeCcVersionFingerprint('2.1.280', body)).toBe('309');
  });
});

describe('backfillRequiredFields', () => {
  test('prefers model.limits.max_output_tokens over the gateway fallback when set', () => {
    const model = stubUpstreamModel({ endpoints: { anthropicMessages: {} }, limits: { max_output_tokens: 64000 } });
    const result = backfillRequiredFields(
      {
        model: 'claude-sonnet-4-5-20250929',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 1,
      } as Partial<AnthropicMessagesPayload> as AnthropicMessagesPayload,
      model,
    );
    assertEquals(result.max_tokens, 64000);
  });

  test('backfills temperature to 1 when missing', () => {
    const result = backfillRequiredFields({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    }, defaultModel);
    assertEquals(result.temperature, 1);
  });
});

describe('hoistUserSystemToMessages', () => {
  test('captures a string system into a synthetic user/assistant pair and drops `system`', () => {
    const result = hoistUserSystemToMessages({
      model: 'claude-test',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'real question' }],
      system: 'You are a pirate.',
    });
    assertEquals(result.system, undefined);
    assertEquals(result.messages, [
      { role: 'user', content: [{ type: 'text', text: '[System Instructions]\nYou are a pirate.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Understood. I will follow these instructions.' }] },
      { role: 'user', content: 'real question' },
    ]);
  });
});

describe('synthesizeMetadataUserId', () => {
  test('fills metadata.user_id with the new JSON shape when absent', () => {
    const result = synthesizeMetadataUserId({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello' }],
    }, 'up_test');
    const userId = result.metadata?.user_id;
    if (typeof userId !== 'string') throw new Error('expected user_id to be a string');
    const parsed = parseMetadataUserID(userId);
    if (!parsed?.isNewFormat) throw new Error(`expected new-format user_id, got ${userId}`);
    assertEquals(parsed.accountUuid, '');
    assertEquals(parsed.deviceId.length, 64);
    assertEquals(parsed.sessionId, '80fb0a05-3393-495f-99f1-686f0c95e983');
    assertEquals(validate(parsed.sessionId), true);
    assertEquals(version(parsed.sessionId), 4);
    assertEquals(parse(parsed.sessionId)[8] & 0xc0, 0x80);
  });

  test('session_id differs when system prompt is shared but user message differs', () => {
    const sharedSystem = 'You are a careful research assistant. Always cite sources.';
    const a = shapeUnshapedClaudeCodeBody({
      model: 'm',
      max_tokens: 1,
      system: sharedSystem,
      messages: [{ role: 'user', content: 'What is the capital of France?' }],
    }, defaultModel, 'up_test');
    const b = shapeUnshapedClaudeCodeBody({
      model: 'm',
      max_tokens: 1,
      system: sharedSystem,
      messages: [{ role: 'user', content: 'Who wrote The Great Gatsby?' }],
    }, defaultModel, 'up_test');

    const ad = parseMetadataUserID(a.metadata!.user_id!)!;
    const bd = parseMetadataUserID(b.metadata!.user_id!)!;
    expect(ad.sessionId).not.toBe(bd.sessionId);
  });
});

describe('injectDefaultTemplateBlock and cohesive shaping', () => {
  const billingBlock: AnthropicMessagesTextBlockParam = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;' };

  test('preserves ephemeral cache_control when caller already holds 3 breakpoints (total 4 = cap)', () => {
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
    const result = injectDefaultTemplateBlock({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 16,
      messages: [{ role: 'user', content: [cachedUserBlock, { type: 'text', text: 'hi' }] }],
      system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
      tools: [cachedTool],
    });
    if (!Array.isArray(result.system)) throw new Error('expected system to be an array');
    assertEquals(result.system.length, 4);
    assertEquals(result.system[3], DEFAULT_TEMPLATE_BLOCK);
    assertEquals(result.system[3]!.cache_control, { type: 'ephemeral', ttl: '5m' });
  });

  test('demotes template cache_control when caller already holds 4 breakpoints', () => {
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
    const result = injectDefaultTemplateBlock({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 16,
      messages: [{ role: 'user', content: [cachedUserBlockA, cachedUserBlockB, { type: 'text', text: 'hi' }] }],
      system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
      tools: [cachedTool],
    });
    if (!Array.isArray(result.system)) throw new Error('expected system to be an array');
    assertEquals(result.system.length, 4);
    const injected = result.system[3]!;
    assertEquals(injected.text, DEFAULT_TEMPLATE_BLOCK.text);
    assertEquals(injected.cache_control, undefined);
  });

  test('shapeUnshapedClaudeCodeBody emits billing, identity, and template blocks in wire order', () => {
    const shaped = shapeUnshapedClaudeCodeBody({
      model: 'claude-sonnet-4-5-20250929',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello world' }],
    }, defaultModel, 'up_test');
    if (!Array.isArray(shaped.system)) throw new Error('expected system to be an array');
    assertEquals(shaped.system.length, 3);
    const fp = shaped.system[0]!.text.match(/cc_version=([\d.]+)\.([0-9a-f]{3});/);
    if (!fp) throw new Error(`expected billing text to embed version.fingerprint, got: ${shaped.system[0]!.text}`);
    assertEquals(fp[1], CLAUDE_CLI_VERSION);
    assertEquals(shaped.system[0]!.text.endsWith('cch=00000;'), true);
    assertEquals(shaped.system[1], IDENTITY_BLOCK);
    assertEquals(shaped.system[2], DEFAULT_TEMPLATE_BLOCK);
  });
});
