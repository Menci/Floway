import { loadCodexCatalog } from '../../data-plane/codex/models.ts';
import { type AuthedContext, effectiveUpstreamIdsFromContext, sessionIdFromContext, userFromContext } from '../../middleware/auth.ts';
import type { CtxWithJson, CtxWithQuery } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import type { clientSettingsOverridesBody, codexModelsQuery } from '../schemas.ts';

export const getClientSettings = async (c: AuthedContext) => {
  const userId = userFromContext(c).id;
  const repo = getRepo();
  const [global, user] = await Promise.all([
    repo.clientSettings.get('global', 'global'),
    repo.clientSettings.get('user', String(userId)),
  ]);
  return c.json({ global, user });
};

export const getCodexModelsPreview = async (c: CtxWithQuery<typeof codexModelsQuery>) => {
  const query = c.req.valid('query');
  const sessionUpstreamIds = effectiveUpstreamIdsFromContext(c);
  const requested = query.scoped === 'true' ? (query.upstream_id ?? []) : null;
  const upstreamIds = requested === null
    ? sessionUpstreamIds
    : sessionUpstreamIds === null
      ? requested
      : requested.filter(id => sessionUpstreamIds.includes(id));
  if (upstreamIds !== null && upstreamIds.length === 0) {
    return c.json({ slugs: [] as string[] });
  }
  const { models } = await loadCodexCatalog(userFromContext(c), undefined, upstreamIds, getRepo(), []);
  return c.json({ slugs: models.map(model => model.slug) });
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
