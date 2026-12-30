import type { authLoginBody } from '../schemas.ts';
import { dummyPasswordHash, verifyPassword } from '../shared/passwords.ts';
import { describeSessionUser, openSession } from './session.ts';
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
  return await verifyPassword(password, user.passwordHash) ? user : null;
};

export const authLogin = async (c: CtxWithJson<typeof authLoginBody>) => {
  const user = await resolveLoginUser(c);
  if (!user) return c.json({ error: 'Invalid email, username, or password' }, 401);
  return c.json(await openSession(user, null));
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
  return c.json({
    user: await describeSessionUser(user),
    viaApiKey,
    apiKey,
  });
};
