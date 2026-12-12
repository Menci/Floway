import { expect, test } from 'vitest';

import { requestApp, setupAppTest } from '../../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('admin writes global client settings and non-admin reads global alongside own overrides', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  const userSession = (await repo.sessions.create(apiKey.userId)).id;

  const initial = await requestApp('/api/client-settings', {
    headers: { 'x-floway-session': userSession },
  });
  assertEquals(initial.status, 200);
  assertEquals(await initial.json(), { global: {}, user: {} });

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
      openaiResponsesPingKeepAlive: true,
    }),
  });
  assertEquals(globalPut.status, 200);
  assertEquals(await globalPut.json(), {
    global: {
      randomizeUpstreams: true,
      openaiResponsesRetentionSeconds: 7 * 86400,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
      openaiResponsesPingKeepAlive: true,
    },
  });

  const userPut = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      openaiResponsesPingKeepAlive: false,
    }),
  });
  assertEquals(userPut.status, 200);
  assertEquals(await userPut.json(), {
    user: {
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      openaiResponsesPingKeepAlive: false,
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
      openaiResponsesPingKeepAlive: true,
    },
    user: {
      randomizeUpstreams: false,
      openaiResponsesRetentionSeconds: 0,
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
      openaiResponsesPingKeepAlive: false,
    },
  });

  // Clearing a user override with empty per-protocol normalizes back to {}.
  const cleared = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ earlyStreamResponse: { mode: 'per-protocol', protocols: {} } }),
  });
  assertEquals(cleared.status, 200);
  assertEquals(await cleared.json(), { user: {} });
});

test('PUT /api/users/me/client-settings requires a dashboard session and rejects invalid payloads', async () => {
  const { repo, apiKey } = await setupAppTest();
  const userSession = (await repo.sessions.create(apiKey.userId)).id;

  const withApiKey = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({}),
  });
  assertEquals(withApiKey.status, 401);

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

  const invalidPingKeepAlive = await requestApp('/api/users/me/client-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': userSession },
    body: JSON.stringify({ openaiResponsesPingKeepAlive: 'yes' }),
  });
  expect(invalidPingKeepAlive.status).toBe(400);
});
