import { expect, test } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { backfillRequiredFields } from '../../../../../src/pipelines/chat/anthropic-messages/stages/backfill-required-fields.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS, type AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModel } from '@floway-dev/test-utils';
import { toUpstreamModelSnapshot, type UpstreamModelSnapshot } from '@floway-dev/upstream';

const runBackfill = async (options: {
  shaped: boolean;
  payload: Partial<AnthropicMessagesPayload>;
  maxOutputTokens?: number;
}) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  let capturedPayload: AnthropicMessagesPayload | undefined;
  const ending = canary.space.defineStage({
    name: 'test.capture',
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: { provides: {} },
    async execute(facts) {
      capturedPayload = facts.payload;
      return {};
    },
  });

  const pipeline = canary.space.compose('test.backfill-required-fields', {
    entry: {
      payload: required<AnthropicMessagesPayload>(),
      'claudeCode.shaped': required<boolean>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {},
    stages: [canary.assert, backfillRequiredFields, canary.inject],
    ending,
  });

  const model = toUpstreamModelSnapshot(stubUpstreamModel({
    endpoints: { anthropicMessages: {} },
    limits: options.maxOutputTokens === undefined ? {} : { max_output_tokens: options.maxOutputTokens },
  }));
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {
    payload: options.payload as AnthropicMessagesPayload,
    'claudeCode.shaped': options.shaped,
    model,
  }, { services: createTestUpstreamServices() });
  await call;
  host.discard(call);
  host.close();
  return capturedPayload!;
};

test('backfill-required-fields falls back to ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS and backfills temperature when missing', async () => {
  const payload = await runBackfill({
    shaped: false,
    payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] },
  });
  expect(payload.max_tokens).toBe(ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS);
  expect(payload.temperature).toBe(1);
});

test('backfill-required-fields prefers model.limits.max_output_tokens, preserves caller temperature: 0, and skips shaped requests', async () => {
  const unshaped = await runBackfill({
    shaped: false,
    maxOutputTokens: 64000,
    payload: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }], temperature: 0 },
  });
  expect(unshaped.max_tokens).toBe(64000);
  expect(unshaped.temperature).toBe(0);

  const shaped = await runBackfill({
    shaped: true,
    maxOutputTokens: 64000,
    payload: { model: 'claude-sonnet-4-5', max_tokens: 128, messages: [{ role: 'user', content: 'hi' }] },
  });
  expect(shaped.max_tokens).toBe(128);
  expect(shaped.temperature).toBeUndefined();
});
