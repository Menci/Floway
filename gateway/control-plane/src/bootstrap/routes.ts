import type { Context } from 'hono';

import { getRepo } from '@floway-dev/gateway-repo';
import { getRuntimeInfo } from '@floway-dev/gateway-runtime';

// Public by design: fetched once at dashboard boot before authentication.
export const getBootstrap = async (c: Context) => {
  const settings = await getRepo().siteSettings.get();
  return c.json({
    site_name: settings.siteName,
    runtime: getRuntimeInfo(c.req.raw),
  });
};
