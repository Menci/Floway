import type { clientSettingsOverridesBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { authMethodFromContext, userFromContext, type AuthedContext, type CtxWithJson } from '@floway-dev/gateway-runtime';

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
  if (authMethodFromContext(c) === 'api-key') {
    return c.json({ error: 'Client settings require a signed-in dashboard session or admin key' }, 401);
  }
  const userId = userFromContext(c).id;
  const settings = c.req.valid('json');
  await getRepo().clientSettings.save('user', String(userId), settings);
  return c.json({ user: settings });
};
