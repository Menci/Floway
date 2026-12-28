import { readSignInOffer } from '../auth/oidc/config.ts';
import type { siteSettingsBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read cannot sit behind the admin gate
// that owns the write.
//
// `single_sign_on` comes from the environment and is read-only.
export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  const offer = readSignInOffer();
  return c.json({
    site_name: settings.siteName,
    single_sign_on: offer && { provider_name: offer.providerName, start_url: offer.startUrl },
  });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name } = c.req.valid('json');
  await getRepo().siteSettings.save({ siteName: site_name });
  return c.json({ site_name });
};
