import { Hono } from 'hono';
import { expect, test } from 'vitest';

import {
  authenticateRequest,
  controlPlaneAuthMiddleware,
  resolveAuthenticatedApiKey,
  type AuthVars,
} from '../../src/middleware/auth.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { assertEquals } from '@floway-dev/test-utils';

const controlPlaneAuthTestApp = () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', controlPlaneAuthMiddleware);
  app.all('*', c => c.text('ok'));
  return app;
};

const apiKeyOnlyAuthTestApp = () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    const failure = await authenticateRequest(c, { allowSession: false });
    if (failure !== null) return c.json(failure, failure.status);
    await next();
  });
  app.all('*', c => c.text('ok'));
  return app;
};

test('ADMIN_KEY presented as x-api-key is rejected with login hint', async () => {
  const { adminKey } = await setupAppTest();

  const controlRes = await controlPlaneAuthTestApp().request('/api/keys', { headers: { 'x-api-key': adminKey } });
  assertEquals(controlRes.status, 401);
  expect(await controlRes.json()).toEqual({
    error: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).',
  });

  const dataRes = await apiKeyOnlyAuthTestApp().request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': adminKey },
  });
  assertEquals(dataRes.status, 401);
  expect(await dataRes.json()).toEqual({
    status: 401,
    reason: 'admin_key_login_only',
    message: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).',
  });
});

test('session token grants control-plane access but is rejected when sessions are disallowed', async () => {
  const { repo } = await setupAppTest();
  const session = await repo.sessions.create(1);

  const okResponse = await controlPlaneAuthTestApp().request('/api/keys', { headers: { 'x-floway-session': session.id } });
  assertEquals(okResponse.status, 200);

  const denied = await apiKeyOnlyAuthTestApp().request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-floway-session': session.id },
  });
  assertEquals(denied.status, 401);
  expect(await denied.json()).toEqual({
    status: 401,
    reason: 'session_not_allowed',
    message: 'Session tokens are only valid on dashboard routes; data-plane requests must use an API key.',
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

  const app = controlPlaneAuthTestApp();
  const response = await app.request('/api/keys', { headers: { 'x-floway-session': session.id } });
  assertEquals(response.status, 401);
  expect(await response.json()).toEqual({ error: 'Invalid session' });

  // The dead session is cleaned up so the next request is a clean miss, not a stale row.
  const followUp = await app.request('/api/keys', { headers: { 'x-floway-session': session.id } });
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

  expect(await resolveAuthenticatedApiKey(repo, 'raw_alice')).toEqual({
    ok: false,
    failure: { status: 401, reason: 'invalid_api_key', message: 'Invalid API key.' },
  });
});

test('disabled API key is rejected as api_key_disabled and accepted once re-enabled', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.update(apiKey.id, { enabled: false });

  expect(await resolveAuthenticatedApiKey(repo, apiKey.key)).toEqual({
    ok: false,
    failure: { status: 401, reason: 'api_key_disabled', message: 'API key is disabled.' },
  });

  const controlRes = await controlPlaneAuthTestApp().request('/api/keys', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(controlRes.status, 401);
  expect(await controlRes.json()).toEqual({ error: 'API key is disabled.' });

  await repo.apiKeys.update(apiKey.id, { enabled: true });
  const accepted = await controlPlaneAuthTestApp().request('/api/keys', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(accepted.status, 200);
});

// A present-but-empty higher-priority source must not shadow a valid
// lower-priority credential. '' is not nullish, so the raw `??` chain used to
// latch onto it and 401 the request without ever consulting the real key —
// exactly what non-standard clients (e.g. Xcode's Claude agent custom-endpoint
// workaround) trigger by sending an empty x-api-key alongside a real Bearer.
test('empty x-api-key does not shadow a valid Authorization: Bearer', async () => {
  const { apiKey } = await setupAppTest();
  const app = controlPlaneAuthTestApp();

  const response = await app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': '', authorization: `Bearer ${apiKey.key}` },
  });
  assertEquals(response.status, 200);
  assertEquals(await response.text(), 'ok');
});
