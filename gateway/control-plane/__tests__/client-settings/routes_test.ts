import { expect, test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('admin writes global client settings and non-admin reads global alongside own overrides', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  const userSession = (await repo.sessions.create(apiKey.userId, null)).id;

  const forbidden = await requestApp('/api/client-settings/global', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ earlyStreamResponse: { mode: 'all', value: true } }),
  });
  assertEquals(forbidden.status, 403);

  const globalPut = await requestApp('/api/client-settings/global', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({
      randomizeUpstreams: true,
      openaiResponsesRetentionSeconds: 7 * 86400,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
      streamItemSerialization: 'always',
      openaiResponsesPingKeepAlive: true,
      anthropicMessagesSafeguardsModels: ['decision-guard', 'claude-haiku-.*'],
      codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
      openaiChatCompletionsReasoningTextField: 'reasoning_content',
      openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    }),
  });
  assertEquals(globalPut.status, 200);
  assertEquals(await globalPut.json(), {
    global: {
      randomizeUpstreams: true,
      openaiResponsesRetentionSeconds: 7 * 86400,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
      streamItemSerialization: 'always',
      openaiResponsesPingKeepAlive: true,
      anthropicMessagesSafeguardsModels: ['decision-guard', 'claude-haiku-.*'],
      codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
      openaiChatCompletionsReasoningTextField: 'reasoning_content',
      openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    },
  });

  const userPut = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      streamItemSerialization: 'auto',
      openaiResponsesPingKeepAlive: false,
      anthropicMessagesSafeguardsModels: [],
      codexAutoApprovalModels: [],
      openaiChatCompletionsReasoningTextField: 'reasoning',
      openaiChatCompletionsRoundTripSidecar: 'off',
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    }),
  });
  assertEquals(userPut.status, 200);
  assertEquals(await userPut.json(), {
    user: {
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      streamItemSerialization: 'auto',
      openaiResponsesPingKeepAlive: false,
      anthropicMessagesSafeguardsModels: [],
      codexAutoApprovalModels: [],
      openaiChatCompletionsReasoningTextField: 'reasoning',
      openaiChatCompletionsRoundTripSidecar: 'off',
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    },
  });

  const read = await requestApp('/api/client-settings', {
    headers: { 'x-floway-session': userSession },
  });
  assertEquals(read.status, 200);
  assertEquals(await read.json(), {
    global: {
      randomizeUpstreams: true,
      openaiResponsesRetentionSeconds: 7 * 86400,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
      streamItemSerialization: 'always',
      openaiResponsesPingKeepAlive: true,
      anthropicMessagesSafeguardsModels: ['decision-guard', 'claude-haiku-.*'],
      codexAutoApprovalModels: ['gpt-.*-luna', 'codex-auto-review'],
      openaiChatCompletionsReasoningTextField: 'reasoning_content',
      openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    },
    user: {
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      streamItemSerialization: 'auto',
      openaiResponsesPingKeepAlive: false,
      anthropicMessagesSafeguardsModels: [],
      codexAutoApprovalModels: [],
      openaiChatCompletionsReasoningTextField: 'reasoning',
      openaiChatCompletionsRoundTripSidecar: 'off',
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    },
  });

  const cleared = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ earlyStreamResponse: { mode: 'per-protocol', protocols: {} } }),
  });
  assertEquals(cleared.status, 200);
  assertEquals(await cleared.json(), { user: {} });
});

test('PUT /api/users/me/client-settings allows admin key, rejects API key, and rejects invalid payloads', async () => {
  const { adminKey, repo, apiKey } = await setupAppTest();
  const userSession = (await repo.sessions.create(apiKey.userId, null)).id;

  const withApiKey = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({}),
  });
  assertEquals(withApiKey.status, 401);

  const withAdminKey = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-admin-key': adminKey },
    body: JSON.stringify({ randomizeUpstreams: true }),
  });
  assertEquals(withAdminKey.status, 200);
  assertEquals(await withAdminKey.json(), { user: { randomizeUpstreams: true } });

  const invalidProtocol = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ earlyStreamResponse: { mode: 'per-protocol', protocols: { unknownProtocol: true } } }),
  });
  expect(invalidProtocol.status).toBe(400);

  const invalidRetention = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ openaiResponsesRetentionSeconds: 3600 }),
  });
  expect(invalidRetention.status).toBe(400);

  const invalidSerialization = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ streamItemSerialization: 'never' }),
  });
  expect(invalidSerialization.status).toBe(400);

  for (const invalid of [['('], ['   '], ['a)|(?:b'], 'codex-auto-review', null]) {
    const res = await requestApp('/api/users/me/client-settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
      body: JSON.stringify({ codexAutoApprovalModels: invalid }),
    });
    expect(res.status).toBe(400);
  }
  const invalidSafeguards = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ anthropicMessagesSafeguardsModels: ['('] }),
  });
  expect(invalidSafeguards.status).toBe(400);

  for (const invalidPayload of [
    { openaiChatCompletionsReasoningTextField: 'thinking' },
    { openaiChatCompletionsRoundTripSidecar: 'none' },
    { openaiChatCompletionsNormalizeSameProtocolReasoning: 'yes' },
  ]) {
    const res = await requestApp('/api/users/me/client-settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
      body: JSON.stringify(invalidPayload),
    });
    expect(res.status).toBe(400);
  }
});
