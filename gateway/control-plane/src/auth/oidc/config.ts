import { getRepo } from '@floway-dev/gateway-repo';

// The dashboard route the provider sends the browser back to. It stays outside
// `/auth/*`, which every deployment target routes to the gateway.
const CALLBACK_PATH = '/login/callback';

const HOUR_MS = 60 * 60 * 1000;

export interface OidcConfig {
  readonly issuer: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  // Taken from settings because request headers behind a reverse proxy do not
  // reliably carry the deployment's public origin.
  readonly publicOrigin: string;
  readonly scopes: string;
  readonly defaultGroupIds: readonly number[];
  // The provider is only consulted at sign-in, so this bounds how long someone
  // it no longer admits keeps dashboard access.
  readonly sessionTtlMs: number;
}

export const loadOidcConfig = async (): Promise<OidcConfig | null> => {
  const { enabled, issuer, clientId, clientSecret, publicOrigin, scopes, defaultGroupIds, sessionTtlHours } = await getRepo().singleSignOn.get();
  if (!enabled) return null;
  return {
    issuer: new URL(issuer),
    clientId,
    clientSecret,
    redirectUri: `${publicOrigin}${CALLBACK_PATH}`,
    publicOrigin,
    scopes,
    defaultGroupIds,
    sessionTtlMs: sessionTtlHours * HOUR_MS,
  };
};
