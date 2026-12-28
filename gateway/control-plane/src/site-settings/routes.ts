import { loadOidcConfig } from '../auth/oidc/config.ts';
import type { siteSettingsBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read cannot sit behind the admin gate
// that owns the write.
//
// `single_sign_on` is what the sign-in page offers, and read-only here: the
// settings behind it hold a secret and have an admin route of their own.
export const getSiteSettings = async (c: AuthedContext) => {
  const [settings, signIn] = await Promise.all([getRepo().siteSettings.get(), loadOidcConfig()]);
  return c.json({
    site_name: settings.siteName,
    single_sign_on: signIn && { provider_name: signIn.providerName, start_url: signIn.startUrl },
  });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name } = c.req.valid('json');
  await getRepo().siteSettings.save({ siteName: site_name });
  return c.json({ site_name });
};
