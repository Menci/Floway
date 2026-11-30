import { expect, test } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { hoistUserSystemToMessages } from '../../../../../src/pipelines/chat/anthropic-messages/stages/hoist-user-system-to-messages.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';

const runHoist = async (payload: AnthropicMessagesPayload, shaped = false) => {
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

  const pipeline = canary.space.compose('test.hoist-user-system-to-messages', {
    entry: {
      payload: required<AnthropicMessagesPayload>(),
      'claudeCode.shaped': required<boolean>(),
    },
    exit: {},
    stages: [canary.assert, hoistUserSystemToMessages, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    { payload, 'claudeCode.shaped': shaped },
    { services: createTestUpstreamServices() },
  );
  await call;
  host.discard(call);
  host.close();
  return capturedPayload!;
};

test('hoist-user-system-to-messages joins array system blocks with double newlines, skips empty blocks, and drops system', async () => {
  const result = await runHoist({
    model: 'claude-test',
    max_tokens: 16,
    system: [
      { type: 'text', text: 'First instruction.' },
      { type: 'text', text: '' },
      { type: 'text', text: 'Second instruction.' },
    ],
    messages: [{ role: 'user', content: 'real question' }],
  });

  expect(result.system).toBeUndefined();
  expect(result.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: '[System Instructions]\nFirst instruction.\n\nSecond instruction.' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Understood. I will follow these instructions.' }] },
    { role: 'user', content: 'real question' },
  ]);
});

test('hoist-user-system-to-messages strips empty system without injecting synthetic turns and skips shaped requests', async () => {
  const emptyString = await runHoist({
    model: 'claude-test',
    max_tokens: 16,
    system: '',
    messages: [{ role: 'user', content: 'hi' }],
  });
  expect(emptyString.system).toBeUndefined();
  expect(emptyString.messages).toEqual([{ role: 'user', content: 'hi' }]);

  const emptyArray = await runHoist({
    model: 'claude-test',
    max_tokens: 16,
    system: [{ type: 'text', text: '' }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  expect(emptyArray.system).toBeUndefined();
  expect(emptyArray.messages).toEqual([{ role: 'user', content: 'hi' }]);

  const shaped = await runHoist({
    model: 'claude-test',
    max_tokens: 16,
    system: 'Keep verbatim.',
    messages: [{ role: 'user', content: 'hi' }],
  }, true);
  expect(shaped.system).toBe('Keep verbatim.');
  expect(shaped.messages).toEqual([{ role: 'user', content: 'hi' }]);
});
