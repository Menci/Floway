import type { siteSettingsBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext } from '@floway-dev/gateway-runtime';
import type { CtxWithJson } from '@floway-dev/upstream-control-plane';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read cannot sit behind the admin gate
// that owns the write.
export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json({ site_name: settings.siteName });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name } = c.req.valid('json');
  await getRepo().siteSettings.save({ siteName: site_name });
  return c.json({ site_name });
};
