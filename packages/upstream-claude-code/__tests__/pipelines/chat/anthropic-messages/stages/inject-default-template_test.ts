import { expect, test } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { DEFAULT_TEMPLATE_BLOCK, IDENTITY_BLOCK } from '../../../../../src/pipelines/chat/anthropic-messages/lib/system-blocks.ts';
import { injectDefaultTemplate } from '../../../../../src/pipelines/chat/anthropic-messages/stages/inject-default-template.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesClientTool,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';

const billingBlock: AnthropicMessagesTextBlockParam = {
  type: 'text',
  text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;',
};

const runInjectTemplate = async (payload: AnthropicMessagesPayload, shaped = false) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  let capturedPayload: AnthropicMessagesPayload | undefined;
  const ending = canary.space.defineStage({
    name: 'test.capture',
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
      },
    },
    return: { provides: {} },
    async execute(facts) {
      capturedPayload = facts.payload;
      return {};
    },
  });

  const pipeline = canary.space.compose('test.inject-default-template', {
    entry: {
      payload: required<AnthropicMessagesPayload>(),
      'claudeCode.shaped': required<boolean>(),
    },
    exit: {},
    stages: [canary.assert, injectDefaultTemplate, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    { payload, 'claudeCode.shaped': shaped },
    { services: createTestUpstreamServices() },
  );
  try {
    await call;
    return capturedPayload!;
  } finally {
    host.discard(call);
    host.close();
  }
};

test('inject-default-template counts cache_control breakpoints across system, tools, and messages and demotes at the 4-breakpoint cap', async () => {
  const cachedTool: AnthropicMessagesClientTool = {
    name: 'lookup',
    input_schema: { type: 'object' },
    cache_control: { type: 'ephemeral' },
  };
  const cachedSystemBlock: AnthropicMessagesTextBlockParam = {
    citations: null,
    type: 'text',
    text: 'cached system fragment',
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

  // 3 breakpoints (1 system + 1 tool + 1 message) -> keeps cache_control on DEFAULT_TEMPLATE_BLOCK.
  const underCap = await runInjectTemplate({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: [cachedUserBlockA, { type: 'text', text: 'hi' }] }],
    system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
    tools: [cachedTool],
  });
  expect(Array.isArray(underCap.system)).toBe(true);
  expect(underCap.system).toHaveLength(4);
  expect((underCap.system as AnthropicMessagesTextBlockParam[])[3]).toEqual(DEFAULT_TEMPLATE_BLOCK);

  // 4 breakpoints (1 system + 1 tool + 2 messages) -> demotes template to uncached text block.
  const atCap = await runInjectTemplate({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: [cachedUserBlockA, cachedUserBlockB, { type: 'text', text: 'hi' }] }],
    system: [billingBlock, IDENTITY_BLOCK, cachedSystemBlock],
    tools: [cachedTool],
  });
  expect(Array.isArray(atCap.system)).toBe(true);
  expect(atCap.system).toHaveLength(4);
  expect((atCap.system as AnthropicMessagesTextBlockParam[])[3]).toEqual({
    type: 'text',
    text: DEFAULT_TEMPLATE_BLOCK.text,
  });
});

test('inject-default-template rejects non-array system and skips shaped requests', async () => {
  await expect(runInjectTemplate({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    system: 'not-an-array',
    messages: [{ role: 'user', content: 'hi' }],
  })).rejects.toThrow(new TypeError('Claude Code template requires a system block array'));

  const shaped = await runInjectTemplate({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    system: 'kept-as-string',
    messages: [{ role: 'user', content: 'hi' }],
  }, true);
  expect(shaped.system).toBe('kept-as-string');
});
