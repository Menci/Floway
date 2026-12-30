import type { siteSettingsBody } from '../schemas.ts';
import { defaultOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { getRepo, type SiteSettings } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';
import { getRuntimeKind } from '@floway-dev/platform';

const siteSettingsToWire = (settings: SiteSettings) => ({
  site_name: settings.siteName,
  public_origin: settings.publicOrigin,
  offload_large_request_fields: settings.offloadLargeRequestFields,
  offload_large_request_fields_default: defaultOffloadLargeRequestFields(getRuntimeKind()),
});

export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json(siteSettingsToWire(settings));
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name, public_origin, offload_large_request_fields } = c.req.valid('json');
  const repo = getRepo();
  if (public_origin === null && (await repo.singleSignOn.get()).enabled) {
    return c.json({ error: 'Cannot clear External URL while single sign-on is enabled.' }, 400);
  }
  const settings: SiteSettings = {
    siteName: site_name,
    publicOrigin: public_origin,
    offloadLargeRequestFields: offload_large_request_fields,
  };
  await repo.siteSettings.save(settings);
  return c.json(siteSettingsToWire(settings));
};
