import { parse, validate, version } from 'uuid';
import { expect, test } from 'vitest';

import { parseMetadataUserID } from '../../../../../src/detection.ts';
import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { synthesizeMetadataUserId } from '../../../../../src/pipelines/chat/anthropic-messages/stages/synthesize-metadata-user-id.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

const upstream = stubUpstreamSnapshot({ id: 'up_test', kind: 'claude-code' });

const runSynthesize = async (payload: AnthropicMessagesPayload, shaped = false) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  let capturedPayload: AnthropicMessagesPayload | undefined;
  const ending = canary.space.defineStage({
    name: 'test.capture',
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
        upstream: required<UpstreamSnapshot>(),
      },
    },
    return: { provides: {} },
    async execute(facts) {
      capturedPayload = facts.payload;
      return {};
    },
  });

  const pipeline = canary.space.compose('test.synthesize-metadata-user-id', {
    entry: {
      payload: required<AnthropicMessagesPayload>(),
      'claudeCode.shaped': required<boolean>(),
      upstream: required<UpstreamSnapshot>(),
    },
    exit: {},
    stages: [canary.assert, synthesizeMetadataUserId, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    { payload, 'claudeCode.shaped': shaped, upstream },
    { services: createTestUpstreamServices() },
  );
  await call;
  host.discard(call);
  host.close();
  return capturedPayload!;
};

test('synthesize-metadata-user-id fills JSON user_id, extracts array content text, preserves existing user_id, and skips shaped requests', async () => {
  const synthesized = await runSynthesize({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
  });
  const userId = synthesized.metadata?.user_id;
  if (typeof userId !== 'string') throw new Error('Expected user_id string');
  const parsed = parseMetadataUserID(userId);
  expect(parsed).toMatchObject({
    isNewFormat: true,
    accountUuid: '',
    sessionId: '80fb0a05-3393-495f-99f1-686f0c95e983',
  });
  expect(parsed!.deviceId).toHaveLength(64);
  expect(validate(parsed!.sessionId)).toBe(true);
  expect(version(parsed!.sessionId)).toBe(4);
  expect(parse(parsed!.sessionId)[8]! & 0xc0).toBe(0x80);

  // Array-content text blocks join with '\n' while ignoring non-text blocks.
  const fromArray = await runSynthesize({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: 'first line' },
        { type: 'text', text: 'second line' },
      ],
    }],
  });
  const fromJoinedString = await runSynthesize({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'first line\nsecond line' }],
  });
  expect(fromArray.metadata?.user_id).toBe(fromJoinedString.metadata?.user_id);

  // Preserves existing non-empty metadata.user_id verbatim.
  const existing = await runSynthesize({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: 'custom-caller-id' },
  });
  expect(existing.metadata?.user_id).toBe('custom-caller-id');

  // Skips shaped requests without synthesizing metadata.
  const shaped = await runSynthesize({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
  }, true);
  expect(shaped.metadata).toBeUndefined();
});
