import { Hono } from 'hono';
import { expect, test } from 'vitest';

import { type AuthVars, controlPlaneAuthMiddleware } from '../../src/middleware/auth.ts';
import { initRepo } from '../../src/repo/index.ts';
import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('public control-plane routes bypass auth while protected methods and unknown paths require credentials', async () => {
  await setupAppTest();

  assertEquals((await requestApp('/api/health', {})).status, 200);
  assertEquals((await requestApp('/api/site-settings', {})).status, 200);
  assertEquals((await requestApp('/favicon.ico', {})).status, 204);

  const putSettings = await requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ siteName: 'Blocked' }),
  });
  assertEquals(putSettings.status, 401);
  expect(await putSettings.json()).toEqual({ error: 'Unauthorized' });

  const unknownPath = await requestApp('/does-not-exist', {});
  assertEquals(unknownPath.status, 401);
  expect(await unknownPath.json()).toEqual({ error: 'Unauthorized' });
});

test('ADMIN_KEY presented as x-api-key is rejected with login hint in route protocol envelope', async () => {
  const { adminKey } = await setupAppTest();

  const controlRes = await requestApp('/api/keys', { headers: { 'x-api-key': adminKey } });
  assertEquals(controlRes.status, 401);
  expect(await controlRes.json()).toEqual({
    error: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).',
  });

  const dataRes = await requestApp('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': adminKey },
  });
  assertEquals(dataRes.status, 401);
  expect(await dataRes.json()).toEqual({
    error: {
      message: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).',
      type: 'authentication_error',
      code: 'admin_key_login_only',
    },
  });
});

test('session token grants control-plane access but is rejected on data-plane in protocol envelope', async () => {
  const { repo } = await setupAppTest();
  const session = await repo.sessions.create(1);

  const okResponse = await requestApp('/api/keys', { headers: { 'x-floway-session': session.id } });
  assertEquals(okResponse.status, 200);

  const denied = await requestApp('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-floway-session': session.id },
  });
  assertEquals(denied.status, 401);
  expect(await denied.json()).toEqual({
    error: {
      message: 'Session tokens are only valid on dashboard routes; data-plane requests must use an API key.',
      type: 'authentication_error',
      code: 'session_not_allowed',
    },
  });
});

test('session token for a deleted user is invalidated', async () => {
  const { repo } = await setupAppTest();
  await repo.users.save({
    id: 2,
    username: 'alice',
    passwordHash: 'pbkdf2-sha256$600000$YQ==$YQ==',
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  const session = await repo.sessions.create(2);
  await repo.users.softDelete(2);

  const response = await requestApp('/api/keys', { headers: { 'x-floway-session': session.id } });
  assertEquals(response.status, 401);
  expect(await response.json()).toEqual({ error: 'Invalid session' });

  // The dead session is cleaned up so the next request is a clean miss, not a stale row.
  const followUp = await requestApp('/api/keys', { headers: { 'x-floway-session': session.id } });
  assertEquals(followUp.status, 401);
  initRepo(repo);
  expect(await repo.sessions.getByIdAndTouch(session.id)).toBeNull();
});

test('API key whose owner was deleted is rejected as invalid_api_key even when disabled', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.users.save({
    id: 2,
    username: 'alice',
    passwordHash: null,
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  await repo.apiKeys.save({
    ...apiKey,
    id: 'key_alice',
    userId: 2,
    key: 'raw_alice',
    enabled: false,
    deletedAt: null,
  });
  await repo.users.softDelete(2);

  const response = await requestApp('/v1beta/models/gemini-test:generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': 'raw_alice' },
  });
  assertEquals(response.status, 401);
  expect(await response.json()).toEqual({
    error: {
      code: 401,
      message: 'Invalid API key.',
      status: 'UNAUTHENTICATED',
    },
  });
});

// A present-but-empty higher-priority source must not shadow a valid
// lower-priority credential. '' is not nullish, so the raw `??` chain used to
// latch onto it and 401 the request without ever consulting the real key —
// exactly what non-standard clients (e.g. Xcode's Claude agent custom-endpoint
// workaround) trigger by sending an empty x-api-key alongside a real Bearer.
test('empty x-api-key does not shadow a valid Authorization: Bearer', async () => {
  const { apiKey } = await setupAppTest();
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', controlPlaneAuthMiddleware);
  app.all('*', c => c.text('ok'));

  const response = await app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': '', authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(response.status, 200);
  assertEquals(await response.text(), 'ok');
});

test('disabled API key is rejected in each protocol envelope and accepted once re-enabled', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.update(apiKey.id, { enabled: false });

  const controlRes = await requestApp('/api/keys', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(controlRes.status, 401);
  expect(await controlRes.json()).toEqual({ error: 'API key is disabled.' });

  const openaiRes = await requestApp('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(openaiRes.status, 401);
  expect(await openaiRes.json()).toEqual({
    error: {
      message: 'API key is disabled.',
      type: 'authentication_error',
      code: 'api_key_disabled',
    },
  });

  const anthropicRes = await requestApp('/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(anthropicRes.status, 401);
  expect(await anthropicRes.json()).toMatchObject({
    type: 'error',
    error: {
      type: 'authentication_error',
      message: 'API key is disabled.',
    },
    request_id: expect.stringMatching(/^req_/),
  });

  const geminiActionRes = await requestApp('/v1beta/models/gemini-test:generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey.key },
  });
  assertEquals(geminiActionRes.status, 401);
  expect(await geminiActionRes.json()).toEqual({
    error: {
      code: 401,
      message: 'API key is disabled.',
      status: 'UNAUTHENTICATED',
    },
  });

  const geminiModelsRes = await requestApp('/v1beta/models', {
    headers: {
      'x-goog-api-key': apiKey.key,
      'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross',
    },
  });
  assertEquals(geminiModelsRes.status, 401);
  expect(await geminiModelsRes.json()).toEqual({
    error: {
      code: 401,
      message: 'API key is disabled.',
      status: 'UNAUTHENTICATED',
    },
  });

  const cohereRes = await requestApp('/v1/rerank', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(cohereRes.status, 401);
  expect(await cohereRes.json()).toEqual({ message: 'API key is disabled.' });

  const jinaRes = await requestApp('/jina/v1/rerank', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(jinaRes.status, 401);
  expect(await jinaRes.json()).toEqual({ detail: 'API key is disabled.' });

  const voyageRes = await requestApp('/voyage/v1/rerank', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(voyageRes.status, 401);
  expect(await voyageRes.json()).toEqual({ detail: 'API key is disabled.' });

  await repo.apiKeys.update(apiKey.id, { enabled: true });
  const accepted = await requestApp('/api/keys', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(accepted.status, 200);
});

test('missing API key and auth-stage panics render in the data-plane route protocol envelope', async () => {
  const { repo, apiKey } = await setupAppTest();

  const missingAnthropic = await requestApp('/v1/messages', { method: 'POST' });
  assertEquals(missingAnthropic.status, 401);
  expect(await missingAnthropic.json()).toMatchObject({
    type: 'error',
    error: {
      type: 'authentication_error',
      message: 'Missing API key.',
    },
    request_id: expect.stringMatching(/^req_/),
  });

  repo.apiKeys.findByRawKey = () => Promise.reject(new Error('auth store unavailable'));
  const panicAnthropic = await requestApp('/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(panicAnthropic.status, 500);
  expect(await panicAnthropic.json()).toMatchObject({
    type: 'error',
    error: {
      type: 'internal_error',
      message: 'auth store unavailable',
    },
  });
});
