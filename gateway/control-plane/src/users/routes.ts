import type { changeOwnPasswordBody, createUserBody, updateOwnEmailBody, updateOwnPreferencesBody, updateUserBody } from '../schemas.ts';
import { generateApiKeyToken } from '../shared/api-key-tokens.ts';
import { hashPassword, verifyPassword } from '../shared/passwords.ts';
import { userToAccountWithGroupsWire, userToDirectoryWire } from './wire.ts';
import { defaultUserPreferences, type UserPreferences } from '@floway-dev/gateway-contracts';
import { notifyDisabledBestEffort } from '@floway-dev/gateway-dump';
import { generateServerSecret, getRepo, SEED_ADMIN_USER_ID, type ApiKey, type User } from '@floway-dev/gateway-repo';
import { authMethodFromContext, sessionIdFromContext, userFromContext, type AuthedContext, type CtxWithJson } from '@floway-dev/gateway-runtime';

const EXTERNAL_PASSWORD_ERROR = 'This account signs in through single sign-on and cannot have a password.';
const EXTERNAL_PASSKEY_ERROR = 'This account signs in through single sign-on and cannot use passkeys.';

const parseUserId = (raw: string): number | null => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
};

const unknownGroupsError = async (ids: readonly number[] | undefined): Promise<string | null> => {
  if (ids === undefined) return null;
  const known = new Set((await getRepo().groups.list()).map(group => group.id));
  const missing = ids.filter(id => !known.has(id));
  return missing.length === 0 ? null : `Unknown group ids: ${missing.join(', ')}`;
};

export const listUsers = async (c: AuthedContext) => {
  const repo = getRepo();
  const users = await repo.users.list();
  const [groupIdsByUser, preferenceRows] = await Promise.all([
    repo.groups.listIdsByUserIds(users.map(user => user.id)),
    repo.userPreferences.listAll(),
  ]);
  const preferencesByUser = new Map(preferenceRows.map(row => [row.userId, row.preferences]));
  return c.json(users.map(user => userToAccountWithGroupsWire(user, groupIdsByUser.get(user.id)!, preferencesByUser.get(user.id) ?? defaultUserPreferences)));
};

export const getUserDirectory = async (c: AuthedContext) => {
  const repo = getRepo();
  const [directory, preferenceRows, externalIdentities, removedExternalUsers] = await Promise.all([
    repo.readUserDirectory(),
    repo.userPreferences.listAll(),
    repo.externalIdentities.listAll(),
    repo.externalIdentities.listRemovedUsers(),
  ]);
  const passkeyCountByUser = await repo.passkeys.countByUserIds(directory.users.map(user => user.id));
  const preferencesByUser = new Map(preferenceRows.map(row => [row.userId, row.preferences]));
  const externalIdentityByUser = new Map(externalIdentities.map(identity => [identity.userId, identity]));
  const groupIdsByUser = new Map(directory.users.map(user => [user.id, [] as number[]]));
  for (const membership of directory.memberships) groupIdsByUser.get(membership.userId)!.push(membership.groupId);
  return c.json({
    users: directory.users.map(user => userToDirectoryWire(
      user,
      preferencesByUser.get(user.id) ?? defaultUserPreferences,
      externalIdentityByUser.get(user.id) ?? null,
      passkeyCountByUser.get(user.id)!,
    )),
    groups: directory.groups,
    memberships: directory.memberships,
    removedExternalUsers,
  });
};

export const createUser = async (c: CtxWithJson<typeof createUserBody>) => {
  const body = c.req.valid('json');
  const repo = getRepo();
  const groupError = await unknownGroupsError(body.groupIds);
  if (groupError) return c.json({ error: groupError }, 400);

  if (await repo.users.findByUsername(body.username)) {
    return c.json({ error: 'That username is already taken (usernames are case-insensitive).' }, 400);
  }
  const email = body.email ?? null;
  if (email !== null && await repo.users.findByEmail(email)) {
    return c.json({ error: 'That email address is already in use.' }, 400);
  }
  const user = await repo.users.createNewUser({
    username: body.username,
    email,
    passwordHash: await hashPassword(body.password),
    isAdmin: body.isAdmin ?? false,
    createdAt: new Date().toISOString(),
    deletedAt: null,
  });

  const defaultKey: ApiKey = {
    id: crypto.randomUUID(),
    userId: user.id,
    name: 'Default',
    key: generateApiKeyToken(),
    serverSecret: generateServerSecret(),
    createdAt: new Date().toISOString(),
    enabled: true,
    upstreamIds: null,
    deletedAt: null,
    dumpRetentionSeconds: null,
  };
  // A new user holds no rule of their own: access comes from the groups picked
  // below and rules an operator writes, never from a grant nobody chose.
  await repo.apiKeys.save(defaultKey);
  if (body.groupIds !== undefined) await repo.groups.replaceUserGroups(user.id, body.groupIds);

  return c.json({
    user: userToAccountWithGroupsWire(user, await repo.groups.listIdsByUserId(user.id), await repo.userPreferences.get(user.id)),
  }, 201);
};

export const updateUser = async (c: CtxWithJson<typeof updateUserBody>) => {
  const id = parseUserId(c.req.param('id')!);
  if (id === null) return c.json({ error: 'Invalid user ID' }, 400);
  const body = c.req.valid('json');
  const actorId = userFromContext(c).id;
  const repo = getRepo();

  const existing = await repo.users.getById(id);
  if (!existing) return c.json({ error: 'User not found' }, 404);
  const groupError = await unknownGroupsError(body.groupIds);
  if (groupError) return c.json({ error: groupError }, 400);

  if (id === SEED_ADMIN_USER_ID && body.isAdmin === false) return c.json({ error: 'Cannot remove administrator access from the primary administrator.' }, 400);
  if (id === actorId && body.isAdmin === false) {
    return c.json({ error: 'You cannot remove your own administrator access.' }, 400);
  }
  if (body.username !== undefined && body.username !== existing.username) {
    const dup = await repo.users.findByUsername(body.username);
    if (dup && dup.id !== id) return c.json({ error: 'That username is already taken (usernames are case-insensitive).' }, 400);
  }
  if (body.email !== undefined && body.email !== null && body.email !== existing.email) {
    const dupEmail = await repo.users.findByEmail(body.email);
    if (dupEmail && dupEmail.id !== id) return c.json({ error: 'That email address is already in use.' }, 400);
  }
  if (body.password !== undefined && await repo.externalIdentities.getByUserId(id)) {
    return c.json({ error: EXTERNAL_PASSWORD_ERROR }, 400);
  }
  const overrides: Partial<User> = {};
  if (body.username !== undefined) overrides.username = body.username;
  if (body.email !== undefined) overrides.email = body.email;
  if (body.password !== undefined) overrides.passwordHash = await hashPassword(body.password);
  if (body.isAdmin !== undefined) overrides.isAdmin = body.isAdmin;
  const next: User = { ...existing, ...overrides };
  await repo.users.save(next, body.groupIds);

  if (body.password !== undefined) {
    const sessionId = sessionIdFromContext(c);
    if (sessionId) await repo.sessions.deleteByUserIdExcept(id, sessionId);
    else await repo.sessions.deleteByUserId(id);
  }

  return c.json(userToAccountWithGroupsWire(next, await repo.groups.listIdsByUserId(id), await repo.userPreferences.get(id)));
};

export const deleteUser = async (c: AuthedContext) => {
  const id = parseUserId(c.req.param('id')!);
  if (id === null) return c.json({ error: 'Invalid user ID' }, 400);
  const actorId = userFromContext(c).id;
  if (id === SEED_ADMIN_USER_ID) return c.json({ error: 'The default administrator cannot be deleted.' }, 400);
  if (id === actorId) return c.json({ error: 'You cannot delete yourself.' }, 400);

  const repo = getRepo();

  // The broker close hook cuts any live SSE subscriber but is best-effort;
  // broker availability never blocks the cascade.
  const keys = await repo.apiKeys.listByUserId(id);
  for (const key of keys) {
    await notifyDisabledBestEffort(key.id, 'deleteUser cascade');
  }

  await repo.apiKeys.softDeleteByUserId(id);
  await repo.sessions.deleteByUserId(id);
  await repo.passkeys.deleteByUserId(id);
  await repo.passkeyChallenges.deleteByUserId(id);
  await repo.groups.deleteMembershipsByUserId(id);
  await repo.accessRecords.deleteByPrincipal({ kind: 'user', id });
  const ok = await repo.users.softDelete(id);
  if (!ok) return c.json({ error: 'User not found' }, 404);
  await repo.userQuotas.deleteByUserId(id);
  return c.json({ ok: true });
};

// Lets a deleted user's provider account sign in again. It then becomes a new
// user: the deleted one, their API keys, and their usage stay as they are.
export const releaseRemovedUser = async (c: AuthedContext<'/users/:id/external-identity'>) => {
  const id = parseUserId(c.req.param('id'));
  if (id === null) return c.json({ error: 'Invalid user ID' }, 400);
  if (!await getRepo().externalIdentities.releaseRemoved(id)) {
    return c.json({ error: 'No deleted user with a single sign-on account has this ID.' }, 404);
  }
  return c.json({ ok: true });
};

export const deleteUserPasskeys = async (c: AuthedContext<'/users/:id/passkeys'>) => {
  const id = parseUserId(c.req.param('id'));
  if (id === null) return c.json({ error: 'Invalid user ID' }, 400);
  const repo = getRepo();
  const existing = await repo.users.getById(id);
  if (!existing) return c.json({ error: 'User not found' }, 404);
  if (await repo.externalIdentities.getByUserId(id)) {
    return c.json({ error: EXTERNAL_PASSKEY_ERROR }, 400);
  }
  await repo.passkeys.deleteByUserId(id);
  await repo.passkeyChallenges.deleteByUserId(id);
  const sessionId = sessionIdFromContext(c);
  if (sessionId) await repo.sessions.deleteByUserIdExcept(id, sessionId);
  else await repo.sessions.deleteByUserId(id);
  return c.json({ ok: true });
};

export const updateOwnEmail = async (c: CtxWithJson<typeof updateOwnEmailBody>) => {
  if (authMethodFromContext(c) === 'api-key') {
    return c.json({ error: 'Updating your email requires a signed-in dashboard session or admin key' }, 401);
  }
  const user = userFromContext(c);
  const { email } = c.req.valid('json');
  const repo = getRepo();
  if (email !== null && email !== user.email) {
    const dup = await repo.users.findByEmail(email);
    if (dup && dup.id !== user.id) {
      return c.json({ error: 'That email address is already in use.' }, 400);
    }
  }
  await repo.users.save({ ...user, email });
  return c.json({ email });
};

export const updateOwnPreferences = async (c: CtxWithJson<typeof updateOwnPreferencesBody>) => {
  if (authMethodFromContext(c) === 'api-key') {
    return c.json({ error: 'Preferences require a signed-in dashboard session or admin key' }, 401);
  }
  const userId = userFromContext(c).id;
  const repo = getRepo();
  const current = await repo.userPreferences.get(userId);
  const body = c.req.valid('json');
  const next: UserPreferences = { ...current, ...body };
  await repo.userPreferences.save(userId, next);
  return c.json({ preferences: next });
};

export const changeOwnPassword = async (c: CtxWithJson<typeof changeOwnPasswordBody>) => {
  const sessionId = sessionIdFromContext(c);
  if (!sessionId) {
    return c.json({ error: 'Changing your password requires a signed-in dashboard session' }, 401);
  }
  const user = userFromContext(c);
  const { currentPassword, newPassword } = c.req.valid('json');
  const repo = getRepo();

  // 400, not 401: the caller's session is valid, and these reject an ineligible
  // account (SSO-bound or passwordless) or an incorrect current password rather
  // than an authentication failure. The dashboard's auth client treats 401 as
  // "session expired" and signs the user out.
  if (await repo.externalIdentities.getByUserId(user.id)) return c.json({ error: EXTERNAL_PASSWORD_ERROR }, 400);
  if (user.passwordHash === null) {
    return c.json({ error: 'This account has no password set; ask an admin to reset it.' }, 400);
  }
  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    return c.json({ error: 'Current password is incorrect' }, 400);
  }

  await repo.users.save({ ...user, passwordHash: await hashPassword(newPassword) });
  await repo.sessions.deleteByUserIdExcept(user.id, sessionId);
  return c.json({ ok: true });
};
