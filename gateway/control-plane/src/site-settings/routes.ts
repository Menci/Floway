import { readOidcConfig } from '../auth/oidc/config.ts';
import { OIDC_START_PATH } from '../auth/oidc/routes.ts';
import type { siteSettingsBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read cannot sit behind the admin gate
// that owns the write.
//
// `single_sign_on` comes from the environment and is read-only. Its start URL is
// absolute because the attempt's cookie belongs to one origin: starting from
// another name of the same server would strand the callback without it.
export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  const oidc = readOidcConfig();
  return c.json({
    site_name: settings.siteName,
    single_sign_on: oidc === null
      ? null
      : { provider_name: oidc.providerName, start_url: `${oidc.origin}${OIDC_START_PATH}` },
  });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name } = c.req.valid('json');
  await getRepo().siteSettings.save({ siteName: site_name });
  return c.json({ site_name });
};
