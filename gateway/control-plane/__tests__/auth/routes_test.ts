import { expect, test } from 'vitest';

import { hashPassword } from '../../src/shared/passwords.ts';
import { buildMockUpstreamRecord, requestApp, setupAppTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { assertEquals } from '@floway-dev/test-utils';

test('/auth/login with blank username + ADMIN_KEY logs in as user 1', async () => {
  const { adminKey } = await setupAppTest();
  const response = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: '', password: adminKey }),
  });

  assertEquals(response.status, 200);
  const body = (await response.json()) as { token: string; user: { id: number; isAdmin: boolean; username: string } };
  expect(body.token).toMatch(/^[0-9a-f]{64}$/);
  assertEquals(body.user.id, 1);
  assertEquals(body.user.isAdmin, true);
  assertEquals(body.user.username, 'admin');
});

test('/auth/login rejects an empty ADMIN_KEY mismatch with 401 rather than a schema error', async () => {
  await setupAppTest({ adminKey: 'real-admin' });
  const response = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: '', password: '' }),
  });
  assertEquals(response.status, 401);
});

test('/auth/login matches the username or email case-insensitively and rejects invalid or deleted emails', async () => {
  const { repo } = await setupAppTest();
  await repo.users.save({
    id: 2,
    username: 'Alice',
    email: 'alice@example.com',
    passwordHash: await hashPassword('hunter2'),
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  await repo.users.save({
    id: 3,
    username: 'deleted-user',
    email: 'deleted@example.com',
    passwordHash: await hashPassword('hunter2'),
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: '2026-01-02T00:00:00.000Z',
  });

  const byUsername = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'ALICE', password: 'hunter2' }),
  });
  assertEquals(byUsername.status, 200);
  assertEquals(((await byUsername.json()) as { user: { id: number } }).user.id, 2);

  const byEmail = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: '  ALICE@Example.COM  ', password: 'hunter2' }),
  });
  assertEquals(byEmail.status, 200);
  assertEquals(((await byEmail.json()) as { user: { id: number; email: string } }).user, {
    id: 2,
    username: 'Alice',
    email: 'alice@example.com',
    isAdmin: false,
    hasExternalIdentity: false,
    passkeyCount: 0,
    canViewPermissions: false,
    canViewUpstreams: false,
    preferences: {
      quotaDisplay: 'remaining',
      language: null,
      uiTextEditor: false,
      mergeModelVariants: false,
      foldSmallSeries: false,
    },
  });

  const wrongPassword = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice@example.com', password: 'wrong' }),
  });
  assertEquals(wrongPassword.status, 401);
  assertEquals(await wrongPassword.json(), { error: 'Invalid email, username, or password' });

  const deletedEmail = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'deleted@example.com', password: 'hunter2' }),
  });
  assertEquals(deletedEmail.status, 401);

  const malformedEmail = await requestApp('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice@', password: 'hunter2' }),
  });
  assertEquals(malformedEmail.status, 400);
});

test('/auth/logout deletes the current session only', async () => {
  const { repo } = await setupAppTest();
  const sessionA = await repo.sessions.create(1, null);
  const sessionB = await repo.sessions.create(1, null);

  const response = await requestApp('/auth/logout', {
    method: 'POST',
    headers: { 'x-floway-session': sessionA.id },
  });
  assertEquals(response.status, 200);

  expect(await repo.sessions.getByIdAndTouch(sessionA.id)).toBeNull();
  expect(await repo.sessions.getByIdAndTouch(sessionB.id)).not.toBeNull();
});

test('/auth/me exposes upstream navigation only for an existing upstream the user can view or edit', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.accessRecords.deleteByPrincipal({ kind: 'user', id: apiKey.userId });
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId: 'deleted-upstream' },
    sortOrder: 0,
    values: { 'Upstream.View': true },
  });

  const dangling = await requestApp('/auth/me', { headers: { 'x-api-key': apiKey.key } });
  assertEquals((await dangling.json()).user.canViewUpstreams, false);

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: 'deleted-upstream' }));
  const visible = await requestApp('/auth/me', { headers: { 'x-api-key': apiKey.key } });
  assertEquals((await visible.json()).user.canViewUpstreams, true);
});

test('/auth/me exposes permission navigation only for an effective Permission.View target', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'user', userId: 999 },
    sortOrder: 0,
    values: { 'Permission.View': true },
  });
  const dangling = await requestApp('/auth/me', { headers: { 'x-api-key': apiKey.key } });
  assertEquals((await dangling.json()).user.canViewPermissions, false);

  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'self' },
    sortOrder: 0,
    values: { 'Permission.View': true },
  });
  const visible = await requestApp('/auth/me', { headers: { 'x-api-key': apiKey.key } });
  assertEquals((await visible.json()).user.canViewPermissions, true);
});

test('/auth/me reports viaApiKey false for x-floway-admin-key and true for x-api-key, and /auth/logout leaves existing sessions intact', async () => {
  const { adminKey, adminSession, apiKey, repo } = await setupAppTest();

  const adminRes = await requestApp('/auth/me', { headers: { 'x-floway-admin-key': adminKey } });
  assertEquals(adminRes.status, 200);
  expect(await adminRes.json()).toMatchObject({
    user: { id: 1, isAdmin: true },
    viaApiKey: false,
    apiKey: null,
  });

  const apiKeyRes = await requestApp('/auth/me', { headers: { 'x-api-key': apiKey.key } });
  assertEquals(apiKeyRes.status, 200);
  expect(await apiKeyRes.json()).toMatchObject({
    user: { id: apiKey.userId },
    viaApiKey: true,
    apiKey: { id: apiKey.id, name: apiKey.name },
  });

  const logoutRes = await requestApp('/auth/logout', {
    method: 'POST',
    headers: { 'x-floway-admin-key': adminKey },
  });
  assertEquals(logoutRes.status, 200);
  expect(await repo.sessions.getByIdAndTouch(adminSession)).not.toBeNull();
});
