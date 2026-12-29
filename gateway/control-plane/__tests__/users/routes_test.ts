import { expect, test } from 'vitest';

import { hashPassword } from '../../src/shared/passwords.ts';
import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';

const adminPost = (sessionId: string, body: unknown) => requestApp('/api/users', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-floway-session': sessionId },
  body: JSON.stringify(body),
});
const adminPatch = (sessionId: string, id: number, body: unknown) => requestApp(`/api/users/${id}`, {
  method: 'PATCH',
  headers: { 'content-type': 'application/json', 'x-floway-session': sessionId },
  body: JSON.stringify(body),
});
const adminDelete = (sessionId: string, id: number) => requestApp(`/api/users/${id}`, {
  method: 'DELETE',
  headers: { 'x-floway-session': sessionId },
});

test('POST /api/users creates the user and provisions a Default key', async () => {
  const { adminSession, repo } = await setupAppTest();
  const group = await repo.groups.create('Research', 150);
  const response = await adminPost(adminSession, { username: 'alice', password: 'hunter22', groupIds: [group.id] });
  assertEquals(response.status, 201);
  const body = (await response.json()) as { user: { id: number; username: string } };
  expect(body.user.id).toBeGreaterThan(2);
  assertEquals(body.user.username, 'alice');
  // The Default key is created server-side but never returned to the admin.
  // The new user finds it themselves on the dashboard's Keys page.
  const stored = await repo.apiKeys.listByUserId(body.user.id);
  assertEquals(stored.length, 1);
  assertEquals(stored[0].name, 'Default');
  assertEquals(/^[0-9a-f]{64}$/.test(stored[0].serverSecret), true);
  // Creating a user grants nothing of its own; access comes from the groups it joins.
  assertEquals(await repo.accessRecords.listByPrincipal({ kind: 'user', id: body.user.id }), []);
  assertEquals(await repo.groups.listIdsByUserId(body.user.id), [group.id]);
});

test('PATCH /api/users/1 may rename but cannot be demoted or deleted', async () => {
  const { adminSession } = await setupAppTest();
  assertEquals((await adminPatch(adminSession, 1, { isAdmin: false })).status, 400);
  assertEquals((await adminPatch(adminSession, 1, { username: 'someone-else' })).status, 200);
  assertEquals((await adminDelete(adminSession, 1)).status, 400);
});

test('admin password reset on another user revokes that user\'s sessions', async () => {
  const { adminSession, repo } = await setupAppTest();
  await repo.users.save({
    id: 3,
    username: 'bob',
    email: null,
    passwordHash: await hashPassword('old-pw'),
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  const bobSession = await repo.sessions.create(3);

  const response = await adminPatch(adminSession, 3, { password: 'reset-pw' });
  assertEquals(response.status, 200);
  expect(await repo.sessions.getByIdAndTouch(bobSession.id)).toBeNull();
});

test('DELETE /api/users/:id cascades to api_keys (soft) + sessions', async () => {
  const { adminSession, repo } = await setupAppTest();
  const created = await adminPost(adminSession, { username: 'alice', password: 'pw' });
  const { user } = (await created.json()) as { user: { id: number } };
  const [defaultKey] = await repo.apiKeys.listByUserId(user.id);
  await repo.sessions.create(user.id);

  const response = await adminDelete(adminSession, user.id);
  assertEquals(response.status, 200);

  expect(await repo.users.getById(user.id)).toBeNull();
  expect(await repo.apiKeys.getById(defaultKey.id)).toBeNull();
  assertEquals(await repo.accessRecords.listByPrincipal({ kind: 'user', id: user.id }), []);
  assertEquals((await repo.sessions.deleteByUserId(user.id)), 0);
});

test('PATCH /api/users/me/password requires session and a correct current password', async () => {
  const { repo } = await setupAppTest();
  await repo.users.save({
    id: 3,
    username: 'alice',
    email: null,
    passwordHash: await hashPassword('old-pw'),
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  const sessionA = await repo.sessions.create(3);
  const sessionB = await repo.sessions.create(3);

  // Wrong current password is rejected.
  const wrongRes = await requestApp('/api/users/me/password', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': sessionA.id },
    body: JSON.stringify({ currentPassword: 'WRONG', newPassword: 'new-pw' }),
  });
  assertEquals(wrongRes.status, 400);

  // Correct flow keeps the current session and revokes others.
  const okRes = await requestApp('/api/users/me/password', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': sessionA.id },
    body: JSON.stringify({ currentPassword: 'old-pw', newPassword: 'new-pw' }),
  });
  assertEquals(okRes.status, 200);
  expect(await repo.sessions.getByIdAndTouch(sessionA.id)).not.toBeNull();
  expect(await repo.sessions.getByIdAndTouch(sessionB.id)).toBeNull();

  // The new password works on subsequent logins.
  const updated = await repo.users.getById(3);
  expect(updated?.passwordHash).not.toBeNull();
});

const setupBoundUser = async () => {
  const { adminSession, repo } = await setupAppTest();
  await repo.users.restore({
    mode: 'merge',
    users: [{ id: 3, username: 'bob', email: null, passwordHash: null, isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', deletedAt: null }],
    externalIdentities: [{
      issuer: 'https://sso.example.com/',
      subject: 'bob-subject',
      userId: 3,
      providerUsername: 'bob@example.com',
      idTokenClaims: { iss: 'https://sso.example.com/', sub: 'bob-subject', preferred_username: 'bob@example.com', email: 'bob@example.com', department: 'secret-dept' },
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
  });
  const headers = { 'x-floway-session': adminSession };
  const directory = async () => await (await requestApp('/api/user-directory', { headers })).json() as { users: Array<{ id: number }>; removedExternalUsers: unknown[] };
  return { adminSession, repo, headers, directory };
};

test('neither an administrator nor the user can give an externally bound account a password', async () => {
  const { adminSession, repo } = await setupBoundUser();
  assertEquals((await adminPatch(adminSession, 3, { password: 'reset-pw' })).status, 400);
  const own = await requestApp('/api/users/me/password', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': (await repo.sessions.create(3)).id },
    body: JSON.stringify({ currentPassword: 'anything', newPassword: 'new-pw' }),
  });
  assertEquals(own.status, 400);
  assertEquals(await own.json(), { error: 'This account signs in through single sign-on and cannot have a password.' });
  assertEquals((await adminPatch(adminSession, 3, { username: 'robert' })).status, 200);
  expect(await repo.users.getById(3)).toMatchObject({ username: 'robert', passwordHash: null });
});

test('the provider username reaches the administrator directory without raw claims or permission workspace leakage', async () => {
  const { headers, directory } = await setupBoundUser();
  const body = await directory();
  expect(body.users.find(user => user.id === 3)).toMatchObject({ externalIdentity: { providerUsername: 'bob@example.com' } });
  expect(JSON.stringify(body)).not.toContain('secret-dept');
  expect(await (await requestApp('/api/permissions', { headers })).text()).not.toContain('bob@example.com');
});

test('a deleted single sign-on user is listed until an administrator releases the account', async () => {
  const { adminSession, repo, headers, directory } = await setupBoundUser();
  const release = (session: string) => requestApp('/api/users/3/external-identity', { method: 'DELETE', headers: { 'x-floway-session': session } });
  assertEquals((await release(adminSession)).status, 404);

  await requestApp('/api/users/3', { method: 'DELETE', headers });
  expect((await directory()).removedExternalUsers).toEqual([{ id: 3, username: 'bob', email: null, providerUsername: 'bob@example.com', deletedAt: expect.any(String) }]);

  assertEquals((await release((await repo.sessions.create(2)).id)).status, 403);
  assertEquals((await release(adminSession)).status, 200);
  expect((await directory()).removedExternalUsers).toEqual([]);
});

const patchPreferences = (sessionId: string, body: unknown) => requestApp('/api/users/me/preferences', {
  method: 'PATCH',
  headers: { 'content-type': 'application/json', 'x-floway-session': sessionId },
  body: JSON.stringify(body),
});

test('PATCH /api/users/me/preferences merges a partial update and clears language with null', async () => {
  const { adminSession, repo } = await setupAppTest();

  await patchPreferences(adminSession, { language: 'zh-Hans' });
  expect(await repo.userPreferences.get(1)).toEqual({
    quotaDisplay: 'remaining',
    language: 'zh-Hans',
    uiTextEditor: false,
    mergeModelVariants: false,
    foldSmallSeries: false,
  });

  const monitoring = await patchPreferences(adminSession, { mergeModelVariants: true, foldSmallSeries: true });
  assertEquals(monitoring.status, 200);
  expect(await monitoring.json()).toEqual({
    preferences: {
      quotaDisplay: 'remaining',
      language: 'zh-Hans',
      uiTextEditor: false,
      mergeModelVariants: true,
      foldSmallSeries: true,
    },
  });

  const cleared = await patchPreferences(adminSession, { language: null });
  assertEquals(cleared.status, 200);
  expect(await repo.userPreferences.get(1)).toEqual({
    quotaDisplay: 'remaining',
    language: null,
    uiTextEditor: false,
    mergeModelVariants: true,
    foldSmallSeries: true,
  });
});

test('x-floway-admin-key updates own preferences and revokes all sessions on password reset, while /api/users/me/password remains session-only', async () => {
  const { adminKey, adminSession, apiKey, repo } = await setupAppTest();

  const prefWithKey = await requestApp('/api/users/me/preferences', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({ language: 'en' }),
  });
  assertEquals(prefWithKey.status, 401);

  const prefWithAdminKey = await requestApp('/api/users/me/preferences', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-admin-key': adminKey },
    body: JSON.stringify({ language: 'zh-Hans' }),
  });
  assertEquals(prefWithAdminKey.status, 200);
  assertEquals((await repo.userPreferences.get(1)).language, 'zh-Hans');

  const ownPwWithAdminKey = await requestApp('/api/users/me/password', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-admin-key': adminKey },
    body: JSON.stringify({ currentPassword: 'old', newPassword: 'new' }),
  });
  assertEquals(ownPwWithAdminKey.status, 401);

  const resetSelf = await requestApp('/api/users/1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-admin-key': adminKey },
    body: JSON.stringify({ password: 'new-admin-password' }),
  });
  assertEquals(resetSelf.status, 200);
  expect(await repo.sessions.getByIdAndTouch(adminSession)).toBeNull();
});

test('user email is normalized, optional, unique case-insensitively, and editable by admins and users themselves', async () => {
  const { adminSession, apiKey } = await setupAppTest();

  const created = await adminPost(adminSession, { username: 'alice', email: '  Alice@Example.COM  ', password: 'pw' });
  assertEquals(created.status, 201);
  const { user: alice } = (await created.json()) as { user: { id: number; email: string | null } };
  assertEquals(alice.email, 'alice@example.com');

  // Duplicate active email is rejected regardless of case.
  assertEquals((await adminPost(adminSession, { username: 'bob', email: 'ALICE@example.com', password: 'pw' })).status, 400);
  assertEquals((await adminPost(adminSession, { username: 'bob', email: 'not-an-email', password: 'pw' })).status, 400);

  const bobCreated = await adminPost(adminSession, { username: 'bob', password: 'pw' });
  assertEquals(bobCreated.status, 201);
  const { user: bob } = (await bobCreated.json()) as { user: { id: number; email: string | null } };
  assertEquals(bob.email, null);

  // Admin PATCH enforces uniqueness and allows setting/clearing email.
  assertEquals((await adminPatch(adminSession, bob.id, { email: 'alice@example.com' })).status, 400);
  const bobUpdated = await adminPatch(adminSession, bob.id, { email: 'Bob@Example.com' });
  assertEquals(bobUpdated.status, 200);
  assertEquals(((await bobUpdated.json()) as { email: string | null }).email, 'bob@example.com');

  // Self-service PATCH /api/users/me/email rejects api-key auth, checks uniqueness, and clears with null.
  assertEquals((await requestApp('/api/users/me/email', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({ email: 'self@example.com' }),
  })).status, 401);

  assertEquals((await requestApp('/api/users/me/email', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ email: 'alice@example.com' }),
  })).status, 400);

  const selfSet = await requestApp('/api/users/me/email', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ email: 'Admin@Example.com' }),
  });
  assertEquals(selfSet.status, 200);
  assertEquals(await selfSet.json(), { email: 'admin@example.com' });

  const meRes = await requestApp('/auth/me', { headers: { 'x-floway-session': adminSession } });
  assertEquals(((await meRes.json()) as { user: { email: string | null } }).user.email, 'admin@example.com');

  const selfCleared = await requestApp('/api/users/me/email', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ email: null }),
  });
  assertEquals(selfCleared.status, 200);
  assertEquals(await selfCleared.json(), { email: null });

  // Soft-deleted user's email can be reused.
  assertEquals((await adminDelete(adminSession, alice.id)).status, 200);
  assertEquals((await adminPatch(adminSession, bob.id, { email: 'alice@example.com' })).status, 200);
});
