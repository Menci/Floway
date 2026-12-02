import { parse, validate, version } from 'uuid';
import { test } from 'vitest';

import { parseMetadataUserID } from '../../../../src/client-profiles/claude-code/detection.ts';
import { hoistUserSystemToMessages } from '../../../../src/client-profiles/claude-code/interceptors/hoist-user-system-to-messages.ts';
import { synthesizeMetadataUserId } from '../../../../src/client-profiles/claude-code/interceptors/synthesize-metadata-user-id.ts';
import type { AnthropicMessagesBoundaryCtx } from '../../../../src/client-profiles/claude-code/interceptors/types.ts';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';
import type { UpstreamStreamResult } from '@floway-dev/upstream';

const okEvents = (): Promise<UpstreamStreamResult<AnthropicMessagesStreamEventEx>> =>
  Promise.resolve({ ok: true, events: (async function* () {})(), modelKey: 'test' });

const invocation = (payload: AnthropicMessagesPayload, upstreamId = 'up_test'): AnthropicMessagesBoundaryCtx => ({
  payload,
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
  upstreamId,
});

test('fills metadata.user_id with the new JSON shape when absent', async () => {
  const ctx = invocation({
    model: 'claude-sonnet-4-5-20250929',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hello' }],
  });

  await synthesizeMetadataUserId(ctx, {}, okEvents);

  const userId = ctx.payload.metadata?.user_id;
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

// Regression: synthesize must run BEFORE hoist in the chain, otherwise hoist's
// synthetic `<system>\n${captured}\n</system>` becomes the "first user message"
// the session id derives from — and two unrelated conversations sharing one
// operator system prompt collapse onto the same session_id, breaking prompt
// cache routing and rate-limit accounting.
test('session_id differs when system prompt is shared but user message differs (chain order)', async () => {
  const sharedSystem = 'You are a careful research assistant. Always cite sources.';
  const a = invocation({
    model: 'm',
    max_tokens: 1,
    system: sharedSystem,
    messages: [{ role: 'user', content: 'What is the capital of France?' }],
  });
  const b = invocation({
    model: 'm',
    max_tokens: 1,
    system: sharedSystem,
    messages: [{ role: 'user', content: 'Who wrote The Great Gatsby?' }],
  });

  // Drive the same step pair the production chain does: synthesize first,
  // then hoist. Synthesize sees the operator's real first user message;
  // hoist runs after and rewrites `messages` for the wire shape.
  await synthesizeMetadataUserId(a, {}, () => hoistUserSystemToMessages(a, {}, okEvents));
  await synthesizeMetadataUserId(b, {}, () => hoistUserSystemToMessages(b, {}, okEvents));

  const ad = parseMetadataUserID(a.payload.metadata!.user_id!)!;
  const bd = parseMetadataUserID(b.payload.metadata!.user_id!)!;
  if (ad.sessionId === bd.sessionId) {
    throw new Error('expected different session_ids for distinct user prompts sharing a system prompt');
  }
});

test('prefers pre-rewrite sessionSeedText over messages[0] when provided', async () => {
  const rewrittenSystem = 'Shared system prompt rewritten to user';
  const a: AnthropicMessagesBoundaryCtx = {
    ...invocation({
      model: 'm',
      max_tokens: 1,
      messages: [
        { role: 'user', content: rewrittenSystem },
        { role: 'user', content: 'hello' },
      ],
    }),
    sessionSeedText: 'hello',
  };
  const b: AnthropicMessagesBoundaryCtx = {
    ...invocation({
      model: 'm',
      max_tokens: 1,
      messages: [
        { role: 'user', content: rewrittenSystem },
        { role: 'user', content: 'goodbye' },
      ],
    }),
    sessionSeedText: 'goodbye',
  };

  await synthesizeMetadataUserId(a, {}, okEvents);
  await synthesizeMetadataUserId(b, {}, okEvents);

  const ad = parseMetadataUserID(a.payload.metadata!.user_id!)!;
  const bd = parseMetadataUserID(b.payload.metadata!.user_id!)!;
  // Matches the deterministic session_id for 'hello' without system rewriting.
  assertEquals(ad.sessionId, '80fb0a05-3393-495f-99f1-686f0c95e983');
  if (ad.sessionId === bd.sessionId) {
    throw new Error('expected different session_ids for distinct sessionSeedText values');
  }
});
