import type { Context } from 'hono';

import { OIDC_START_PATH } from '../auth/oidc/routes.ts';
import { describePasskeyOrigin } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import { getRuntimeInfo } from '@floway-dev/gateway-runtime';

// Public by design: fetched at dashboard boot before authentication and
// refreshed when site or single sign-on settings change. `single_sign_on`
// carries only the public button offer; the underlying config holds a client
// secret and has its own admin-only routes. `startUrl` is absolute because the
// attempt's host-only cookie is scoped to the configured host (and https when
// Secure): starting from another hostname or scheme would strand the callback.
export const getBootstrap = async (c: Context) => {
  const repo = getRepo();
  const [settings, singleSignOn] = await Promise.all([repo.siteSettings.get(), repo.singleSignOn.get()]);
  const passkeyOrigin = describePasskeyOrigin(settings.publicOrigin);
  return c.json({
    site_name: settings.siteName,
    public_origin: settings.publicOrigin,
    runtime: getRuntimeInfo(c.req.raw),
    passkey: passkeyOrigin.ready ? { rpId: passkeyOrigin.rpId } : null,
    single_sign_on: singleSignOn.enabled && settings.publicOrigin !== null
      ? { providerName: singleSignOn.providerName, startUrl: `${settings.publicOrigin}${OIDC_START_PATH}` }
      : null,
  });
};
