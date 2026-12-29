import { canViewPermissions } from '../access-control/permission-view.ts';
import { canViewUpstreams } from '../access-control/upstream-edit.ts';
import type { authLoginBody } from '../schemas.ts';
import { dummyPasswordHash, verifyPassword } from '../shared/passwords.ts';
import { type SessionCapabilities, userToSessionWire } from '../users/wire.ts';
import { getRepo, type User } from '@floway-dev/gateway-repo';
import {
  apiKeyFromContext,
  authMethodFromContext,
  resolveAuthenticatedAdminKey,
  sessionIdFromContext,
  userFromContext,
  type AuthedContext,
  type CtxWithJson,
} from '@floway-dev/gateway-runtime';

const sessionCapabilities = async (user: User): Promise<SessionCapabilities> => {
  const [canViewPermissionsValue, canViewUpstreamsValue] = await Promise.all([
    canViewPermissions(user),
    canViewUpstreams(user),
  ]);
  return {
    canViewPermissions: canViewPermissionsValue,
    canViewUpstreams: canViewUpstreamsValue,
  };
};

const resolveLoginUser = async (c: CtxWithJson<typeof authLoginBody>): Promise<User | null> => {
  const { username, password } = c.req.valid('json');
  const repo = getRepo();

  if (username === '') {
    return await resolveAuthenticatedAdminKey(c, repo, password);
  }

  // USERNAME_PATTERN excludes `@`, so email and username namespaces are disjoint.
  const user = username.includes('@')
    ? await repo.users.findByEmail(username.toLowerCase())
    : await repo.users.findByUsername(username);
  // Burn equivalent PBKDF2 work on the no-user / no-hash branch so request
  // latency does not distinguish a real account from a missing one.
  if (!user?.passwordHash) {
    await verifyPassword(password, await dummyPasswordHash());
    return null;
  }
  if (!(await verifyPassword(password, user.passwordHash))) return null;
  return user;
};

export const authLogin = async (c: CtxWithJson<typeof authLoginBody>) => {
  const user = await resolveLoginUser(c);
  if (!user) return c.json({ error: 'Invalid email, username, or password' }, 401);
  const repo = getRepo();
  const [session, capabilities, preferences] = await Promise.all([
    repo.sessions.create(user.id),
    sessionCapabilities(user),
    repo.userPreferences.get(user.id),
  ]);
  return c.json({ token: session.id, user: userToSessionWire(user, capabilities, preferences) });
};

export const authLogout = async (c: AuthedContext) => {
  const sessionId = sessionIdFromContext(c);
  if (sessionId) await getRepo().sessions.deleteById(sessionId);
  return c.json({ ok: true });
};

export const authMe = async (c: AuthedContext) => {
  const user = userFromContext(c);
  const viaApiKey = authMethodFromContext(c) === 'api-key';
  let apiKey: { id: string; name: string } | null = null;
  if (viaApiKey) {
    const { id, name } = apiKeyFromContext(c);
    apiKey = { id, name };
  }
  const [capabilities, preferences] = await Promise.all([
    sessionCapabilities(user),
    getRepo().userPreferences.get(user.id),
  ]);
  return c.json({
    user: userToSessionWire(user, capabilities, preferences),
    viaApiKey,
    apiKey,
  });
};
