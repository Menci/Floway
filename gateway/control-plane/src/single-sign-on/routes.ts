import { SignInFailure } from '../auth/oidc/failure.ts';
import { fetchProviderMetadata } from '../auth/oidc/provider.ts';
import type { singleSignOnSettingsSchema, singleSignOnTestBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';

// The identity provider verifies client ID and secret only during a sign-in, so
// preflight validation checks only discovery metadata.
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

export const putSingleSignOn = async (c: CtxWithJson<typeof singleSignOnSettingsSchema>) => {
  const settings = c.req.valid('json');
  const repo = getRepo();
  if (settings.enabled) {
    const siteSettings = await repo.siteSettings.get();
    if (siteSettings.publicOrigin === null) {
      return c.json({ error: 'Single sign-on requires External URL to be configured in Site settings.' }, 400);
    }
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
