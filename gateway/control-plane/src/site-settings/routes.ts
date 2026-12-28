import type { siteSettingsBody } from '../schemas.ts';
import { defaultOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { AuthedContext, CtxWithJson } from '@floway-dev/gateway-runtime';
import { getRuntimeKind } from '@floway-dev/platform';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read returns only `site_name` outside
// the admin gate that owns `getAdminSiteSettings` and `putSiteSettings`.
export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json({ site_name: settings.siteName });
};

export const getAdminSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json({
    site_name: settings.siteName,
    offload_large_request_fields: settings.offloadLargeRequestFields,
    offload_large_request_fields_default: defaultOffloadLargeRequestFields(getRuntimeKind()),
  });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name, offload_large_request_fields } = c.req.valid('json');
  await getRepo().siteSettings.save({
    siteName: site_name,
    offloadLargeRequestFields: offload_large_request_fields,
  });
  return c.json({
    site_name,
    offload_large_request_fields,
    offload_large_request_fields_default: defaultOffloadLargeRequestFields(getRuntimeKind()),
  });
};
