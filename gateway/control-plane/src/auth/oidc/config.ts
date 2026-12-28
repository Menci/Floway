import { getRepo } from '@floway-dev/gateway-repo';

// The dashboard route the provider sends the browser back to. It stays outside
// `/auth/*`, which every deployment target routes to the gateway.
const CALLBACK_PATH = '/login/callback';

export const OIDC_START_PATH = '/auth/oidc/start';

const HOUR_MS = 60 * 60 * 1000;

export interface OidcConfig {
  readonly providerName: string;
  readonly issuer: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  // The deployment's public origin. Taken from the settings because request
  // headers behind a reverse proxy do not reliably carry it.
  readonly origin: string;
  // Absolute because the attempt's cookie belongs to one origin: starting from
  // another name of the same server would strand the callback without it.
  readonly startUrl: string;
  readonly scopes: string;
  readonly defaultGroupId: number;
  // How long a dashboard session opened through the provider lasts. The provider
  // is only consulted at sign-in, so this bounds how long someone it no longer
  // admits keeps dashboard access.
  readonly sessionTtlMs: number;
}

// Null when single sign-on is off.
export const loadOidcConfig = async (): Promise<OidcConfig | null> => {
  const { enabled, providerName, issuer, clientId, clientSecret, publicOrigin, scopes, defaultGroupId, sessionTtlHours } = await getRepo().singleSignOn.get();
  if (!enabled) return null;
  return {
    providerName,
    issuer: new URL(issuer),
    clientId,
    clientSecret,
    redirectUri: `${publicOrigin}${CALLBACK_PATH}`,
    origin: publicOrigin,
    startUrl: `${publicOrigin}${OIDC_START_PATH}`,
    scopes,
    defaultGroupId: defaultGroupId!,
    sessionTtlMs: sessionTtlHours * HOUR_MS,
  };
};
