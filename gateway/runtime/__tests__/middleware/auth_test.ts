import { Hono } from 'hono';
import { afterEach, expect, test, vi } from 'vitest';

import {
  adminDirectAuthMiddleware,
  authenticateDataPlaneRequest,
  authMethodFromContext,
  controlPlaneAuthMiddleware,
  resolveAuthenticatedAdminKey,
  resolveAuthenticatedApiKey,
  sessionIdFromContext,
  userFromContext,
  type AuthVars,
} from '../../src/middleware/auth.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { initRuntimeKind } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';

afterEach(() => {
  initRuntimeKind('node');
  vi.unstubAllEnvs();
});

const controlPlaneAuthTestApp = () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', controlPlaneAuthMiddleware);
  app.get('/inspect', c => c.json({
    userId: userFromContext(c).id,
    isAdmin: userFromContext(c).isAdmin,
    authMethod: authMethodFromContext(c),
    sessionId: sessionIdFromContext(c) ?? null,
  }));
  app.all('*', c => c.text('ok'));
  return app;
};

const apiKeyOnlyAuthTestApp = () => {
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    const failure = await authenticateDataPlaneRequest(c);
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
    error: 'ADMIN_KEY is only valid via the x-floway-admin-key header on control-plane routes or POST /auth/login (leave username blank).',
  });

  const dataRes = await apiKeyOnlyAuthTestApp().request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-api-key': adminKey },
  });
  assertEquals(dataRes.status, 401);
  expect(await dataRes.json()).toEqual({
    status: 401,
    reason: 'admin_key_login_only',
    message: 'ADMIN_KEY is only valid via the x-floway-admin-key header on control-plane routes or POST /auth/login (leave username blank).',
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

test('x-floway-admin-key authenticates as seed admin on control-plane, rejects mismatches, and is forbidden on data-plane', async () => {
  const { adminKey, apiKey, repo } = await setupAppTest({ adminKey: 'real-admin' });
  const session = await repo.sessions.create(1);
  const app = controlPlaneAuthTestApp();

  const adminRes = await app.request('/inspect', { headers: { 'x-floway-admin-key': adminKey } });
  assertEquals(adminRes.status, 200);
  expect(await adminRes.json()).toEqual({
    userId: 1,
    isAdmin: true,
    authMethod: 'admin-key',
    sessionId: null,
  });

  const sessionRes = await app.request('/inspect', { headers: { 'x-floway-session': session.id } });
  assertEquals(sessionRes.status, 200);
  expect(await sessionRes.json()).toEqual({
    userId: 1,
    isAdmin: true,
    authMethod: 'session',
    sessionId: session.id,
  });

  const apiKeyRes = await app.request('/inspect', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(apiKeyRes.status, 200);
  expect(await apiKeyRes.json()).toEqual({
    userId: apiKey.userId,
    isAdmin: false,
    authMethod: 'api-key',
    sessionId: null,
  });

  const mismatchRes = await app.request('/api/keys', { headers: { 'x-floway-admin-key': 'fake-admin' } });
  assertEquals(mismatchRes.status, 401);

  const emptyWithKey = await app.request('/api/keys', {
    headers: { 'x-floway-admin-key': '', 'x-api-key': apiKey.key },
  });
  assertEquals(emptyWithKey.status, 401);

  const dataPlaneRes = await apiKeyOnlyAuthTestApp().request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-floway-admin-key': adminKey },
  });
  assertEquals(dataPlaneRes.status, 401);
  expect(await dataPlaneRes.json()).toMatchObject({ status: 401, reason: 'admin_key_not_allowed' });

  const unauthedApp = new Hono<{ Variables: AuthVars }>();
  unauthedApp.onError((err, c) => c.text(err.message, 500));
  unauthedApp.get('/unauthed', c => c.text(authMethodFromContext(c)));
  assertEquals((await unauthedApp.request('/unauthed')).status, 500);
});

test('x-floway-admin-key follows dev/prod passwordless rules when ADMIN_KEY is empty or unset', async () => {
  await setupAppTest({ adminKey: '' });
  const app = controlPlaneAuthTestApp();

  assertEquals((await app.request('/api/keys')).status, 401);

  const nodeDevRes = await app.request('/inspect', { headers: { 'x-floway-admin-key': '' } });
  assertEquals(nodeDevRes.status, 200);
  expect(await nodeDevRes.json()).toMatchObject({ userId: 1, authMethod: 'admin-key' });

  vi.stubEnv('NODE_ENV', 'production');
  assertEquals((await app.request('/inspect', { headers: { 'x-floway-admin-key': '' } })).status, 401);
  vi.unstubAllEnvs();

  await setupAppTest({ adminKey: null });
  initRuntimeKind('cloudflare');
  const cfDevRes = await app.request('/inspect', { headers: { 'x-floway-admin-key': '' } });
  assertEquals(cfDevRes.status, 200);
  expect(await cfDevRes.json()).toMatchObject({ userId: 1, authMethod: 'admin-key' });

  await setupAppTest({ adminKey: '' });
  initRuntimeKind('cloudflare');
  const cfProdRes = await app.request('/inspect', {
    headers: { 'x-floway-admin-key': '', 'cf-ray': '9a1b2c3d4e5f6789-SJC' },
  });
  assertEquals(cfProdRes.status, 401);
});

test('resolveAuthenticatedAdminKey throws when seed admin user is missing', async () => {
  const { adminKey, repo } = await setupAppTest();
  await repo.users.softDelete(1);

  const app = new Hono<{ Variables: AuthVars }>();
  app.onError((err, c) => c.text(err.message, 500));
  app.get('/check', async c => {
    await resolveAuthenticatedAdminKey(c, repo, adminKey);
    return c.text('ok');
  });

  const res = await app.request('/check');
  assertEquals(res.status, 500);
});

test('adminDirectAuthMiddleware allows admin session and x-floway-admin-key, rejects admin API key and non-admin callers', async () => {
  const { adminKey, apiKey, repo } = await setupAppTest({ adminKey: 'real-admin' });
  const adminSession = await repo.sessions.create(1);
  await repo.users.save({
    id: 2,
    username: 'bob',
    passwordHash: null,
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  const nonAdminSession = await repo.sessions.create(2);
  await repo.apiKeys.save({
    ...apiKey,
    id: 'key_admin',
    userId: 1,
    key: 'raw_admin_key',
    enabled: true,
    deletedAt: null,
  });

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', controlPlaneAuthMiddleware);
  app.use('/admin-direct/*', adminDirectAuthMiddleware);
  app.get('/admin-direct/check', c => c.json({ ok: true }));

  assertEquals((await app.request('/admin-direct/check', { headers: { 'x-floway-session': adminSession.id } })).status, 200);
  assertEquals((await app.request('/admin-direct/check', { headers: { 'x-floway-admin-key': adminKey } })).status, 200);
  assertEquals((await app.request('/admin-direct/check', { headers: { 'x-api-key': 'raw_admin_key' } })).status, 403);
  assertEquals((await app.request('/admin-direct/check', { headers: { 'x-floway-session': nonAdminSession.id } })).status, 403);
  assertEquals((await app.request('/admin-direct/check', { headers: { 'x-api-key': apiKey.key } })).status, 403);
});
