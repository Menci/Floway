import { expect, test } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { IDENTITY_BLOCK } from '../../../../../src/pipelines/chat/anthropic-messages/lib/system-blocks.ts';
import { injectIdentityBlock } from '../../../../../src/pipelines/chat/anthropic-messages/stages/inject-identity-block.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';

const runInjectIdentity = async (payload: AnthropicMessagesPayload, shaped = false) => {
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

  const pipeline = canary.space.compose('test.inject-identity-block', {
    entry: {
      payload: required<AnthropicMessagesPayload>(),
      'claudeCode.shaped': required<boolean>(),
    },
    exit: {},
    stages: [canary.assert, injectIdentityBlock, canary.inject],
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

test('inject-identity-block appends exact IDENTITY_BLOCK, rejects non-array system, and skips shaped requests', async () => {
  const billing = { type: 'text' as const, text: 'x-anthropic-billing-header: cc_version=2.1.280.abc;' };
  const result = await runInjectIdentity({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    system: [billing],
    messages: [{ role: 'user', content: 'hi' }],
  });
  expect(result.system).toEqual([billing, IDENTITY_BLOCK]);

  await expect(runInjectIdentity({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    system: 'not-an-array',
    messages: [{ role: 'user', content: 'hi' }],
  })).rejects.toThrow(new TypeError('Claude Code identity requires a system block array'));

  const shaped = await runInjectIdentity({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    system: 'kept-as-string',
    messages: [{ role: 'user', content: 'hi' }],
  }, true);
  expect(shaped.system).toBe('kept-as-string');
});
