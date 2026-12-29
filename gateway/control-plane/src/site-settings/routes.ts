import type { siteSettingsBody } from '../schemas.ts';
import { defaultOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { getRepo, type SiteSettings } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';
import { getRuntimeKind } from '@floway-dev/platform';

const siteSettingsToWire = (settings: SiteSettings) => ({
  site_name: settings.siteName,
  offload_large_request_fields: settings.offloadLargeRequestFields,
  offload_large_request_fields_default: defaultOffloadLargeRequestFields(getRuntimeKind()),
});

export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json(siteSettingsToWire(settings));
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name, offload_large_request_fields } = c.req.valid('json');
  const settings: SiteSettings = {
    siteName: site_name,
    offloadLargeRequestFields: offload_large_request_fields,
  };
  await getRepo().siteSettings.save(settings);
  return c.json(siteSettingsToWire(settings));
};
