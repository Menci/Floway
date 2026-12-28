import { externalSessionTtlMs } from '@floway-dev/gateway-runtime';
import { getEnvOptional } from '@floway-dev/platform';

// The dashboard route the provider sends the browser back to. It stays outside
// `/auth/*`, which every deployment target routes to the gateway.
const CALLBACK_PATH = '/login/callback';

const REQUIRED = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_DEFAULT_GROUP_ID',
] as const;

export interface OidcConfig {
  readonly providerName: string;
  readonly issuer: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  // The deployment's public origin. Taken from configuration because request
  // headers behind a reverse proxy do not reliably carry it.
  readonly origin: string;
  readonly scopes: string;
  readonly defaultGroupId: number;
}

const isLoopback = (url: URL): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

const readUrl = (name: string, value: string): URL => {
  if (!URL.canParse(value)) throw new Error(`${name} must be an absolute URL`);
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) {
    throw new Error(`${name} must use https, except on a loopback address`);
  }
  return url;
};

const readEnabled = (): boolean => {
  const value = getEnvOptional('OIDC_ENABLED', '').trim();
  if (value === 'true') return true;
  if (value === '' || value === 'false') return false;
  throw new Error('OIDC_ENABLED must be true or false');
};

// Null when OIDC sign-in is off. A blank variable counts as unset, which is how
// compose files pass through a variable the operator did not define.
export const readOidcConfig = (): OidcConfig | null => {
  if (!readEnabled()) return null;
  const values = Object.fromEntries(REQUIRED.map(name => [name, getEnvOptional(name, '').trim()])) as Record<typeof REQUIRED[number], string>;
  const missing = REQUIRED.filter(name => values[name] === '');
  if (missing.length > 0) throw new Error(`OIDC_ENABLED=true requires ${missing.join(', ')}`);

  const redirectUri = readUrl('OIDC_REDIRECT_URI', values.OIDC_REDIRECT_URI);
  if (redirectUri.href !== `${redirectUri.origin}${CALLBACK_PATH}`) {
    throw new Error(`OIDC_REDIRECT_URI must be the public Floway origin followed by ${CALLBACK_PATH}`);
  }
  const scopes = getEnvOptional('OIDC_SCOPES', '').trim() || 'openid profile';
  if (!scopes.split(/\s+/).includes('openid')) throw new Error('OIDC_SCOPES must include openid');
  if (!/^[1-9]\d*$/.test(values.OIDC_DEFAULT_GROUP_ID)) throw new Error('OIDC_DEFAULT_GROUP_ID must be a group ID');

  return {
    providerName: getEnvOptional('OIDC_PROVIDER_NAME', '').trim() || 'SSO',
    issuer: readUrl('OIDC_ISSUER', values.OIDC_ISSUER),
    clientId: values.OIDC_CLIENT_ID,
    clientSecret: values.OIDC_CLIENT_SECRET,
    redirectUri: redirectUri.href,
    origin: redirectUri.origin,
    scopes,
    defaultGroupId: Number(values.OIDC_DEFAULT_GROUP_ID),
  };
};

// Lets a long-running server refuse to start on settings that would otherwise
// only fail once someone tries to sign in.
export const assertSignInConfiguration = (): void => {
  readOidcConfig();
  externalSessionTtlMs();
};
