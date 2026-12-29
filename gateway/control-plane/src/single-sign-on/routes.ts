import { SignInFailure } from '../auth/oidc/failure.ts';
import { fetchProviderMetadata } from '../auth/oidc/provider.ts';
import type { singleSignOnBody, singleSignOnTestBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';

// Covers what the provider publishes about itself. It accepts or refuses the
// client ID and secret only during a sign-in.
const providerError = async (issuer: string): Promise<string | null> => {
  try {
    await fetchProviderMetadata(new URL(issuer));
    return null;
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    return `The identity provider cannot be used: ${error.message}`;
  }
};

export const getSingleSignOn = async (c: AuthedContext) => c.json(await getRepo().singleSignOn.get());

export const putSingleSignOn = async (c: CtxWithJson<typeof singleSignOnBody>) => {
  const settings = c.req.valid('json');
  const repo = getRepo();
  if (settings.enabled) {
    if (settings.defaultGroupIds.length > 0) {
      const existingGroupIds = new Set((await repo.groups.list()).map(group => group.id));
      if (settings.defaultGroupIds.some(id => !existingGroupIds.has(id))) {
        return c.json({ error: 'One or more default groups no longer exist. Remove them and try again.' }, 400);
      }
    }
    const error = await providerError(settings.issuer);
    if (error !== null) return c.json({ error }, 400);
  }
  await repo.singleSignOn.save(settings);
  return c.json(settings);
};

export const testSingleSignOn = async (c: CtxWithJson<typeof singleSignOnTestBody>) => {
  const error = await providerError(c.req.valid('json').issuer);
  return error === null ? c.json({ ok: true }) : c.json({ error }, 400);
};
