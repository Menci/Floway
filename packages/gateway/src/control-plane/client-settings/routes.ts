import { type AuthedContext, sessionIdFromContext, userFromContext } from '../../middleware/auth.ts';
import type { CtxWithJson } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import type { clientSettingsOverridesBody } from '../schemas.ts';

export const getClientSettings = async (c: AuthedContext) => {
  const userId = userFromContext(c).id;
  const repo = getRepo();
  const [global, user] = await Promise.all([
    repo.clientSettings.get('global', 'global'),
    repo.clientSettings.get('user', String(userId)),
  ]);
  return c.json({ global, user });
};

export const putGlobalClientSettings = async (c: CtxWithJson<typeof clientSettingsOverridesBody>) => {
  const settings = c.req.valid('json');
  await getRepo().clientSettings.save('global', 'global', settings);
  return c.json({ global: settings });
};

export const putOwnClientSettings = async (c: CtxWithJson<typeof clientSettingsOverridesBody>) => {
  const sessionId = sessionIdFromContext(c);
  if (!sessionId) {
    return c.json({ error: 'Client settings require a logged-in dashboard session' }, 401);
  }
  const userId = userFromContext(c).id;
  const settings = c.req.valid('json');
  await getRepo().clientSettings.save('user', String(userId), settings);
  return c.json({ user: settings });
};
