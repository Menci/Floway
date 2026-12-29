import type { Context } from 'hono';

import { loadOidcConfig } from '../auth/oidc/config.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { getRuntimeInfo } from '@floway-dev/gateway-runtime';

// Public by design: fetched once at dashboard boot before authentication.
// `single_sign_on` carries only the public button offer; the underlying config
// holds a client secret and has its own admin-only routes.
export const getBootstrap = async (c: Context) => {
  const [settings, signIn] = await Promise.all([getRepo().siteSettings.get(), loadOidcConfig()]);
  return c.json({
    site_name: settings.siteName,
    runtime: getRuntimeInfo(c.req.raw),
    single_sign_on: signIn && { provider_name: signIn.providerName, start_url: signIn.startUrl },
  });
};
