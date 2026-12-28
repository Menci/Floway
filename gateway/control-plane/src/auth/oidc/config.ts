import { getEnvOptional } from '@floway-dev/platform';

// The dashboard route the provider sends the browser back to. It stays outside
// `/auth/*`, which every deployment target routes to the gateway.
const CALLBACK_PATH = '/login/callback';

export const OIDC_START_PATH = '/auth/oidc/start';

const DEFAULT_SESSION_TTL_HOURS = 168;
const HOUR_MS = 60 * 60 * 1000;

const REQUIRED = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_PUBLIC_ORIGIN',
  'OIDC_DEFAULT_GROUP',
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
  readonly defaultGroup: string;
  // How long a dashboard session opened through the provider lasts. The provider
  // is only consulted at sign-in, so this bounds how long someone it no longer
  // admits keeps dashboard access.
  readonly sessionTtlMs: number;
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

const enabledSetting = (): string => getEnvOptional('OIDC_ENABLED', '').trim();

const readEnabled = (): boolean => {
  const value = enabledSetting();
  if (value === 'true') return true;
  if (value === '' || value === 'false') return false;
  throw new Error('OIDC_ENABLED must be true or false');
};

const readProviderName = (): string => getEnvOptional('OIDC_PROVIDER_NAME', '').trim() || 'SSO';

const readSessionTtlMs = (): number => {
  const raw = getEnvOptional('OIDC_SESSION_TTL_HOURS', '').trim();
  const hours = raw === '' ? DEFAULT_SESSION_TTL_HOURS : Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('OIDC_SESSION_TTL_HOURS must be a positive number of hours');
  return hours * HOUR_MS;
};

// Null when OIDC sign-in is off. A blank variable counts as unset, which is how
// compose files pass through a variable the operator did not define.
export const readOidcConfig = (): OidcConfig | null => {
  if (!readEnabled()) return null;
  const values = Object.fromEntries(REQUIRED.map(name => [name, getEnvOptional(name, '').trim()])) as Record<typeof REQUIRED[number], string>;
  const missing = REQUIRED.filter(name => values[name] === '');
  if (missing.length > 0) throw new Error(`OIDC_ENABLED=true requires ${missing.join(', ')}`);

  const publicUrl = readUrl('OIDC_PUBLIC_ORIGIN', values.OIDC_PUBLIC_ORIGIN);
  if (publicUrl.href !== `${publicUrl.origin}/`) {
    throw new Error(`OIDC_PUBLIC_ORIGIN must be an origin without a path, such as ${publicUrl.origin}`);
  }
  const scopes = getEnvOptional('OIDC_SCOPES', '').trim() || 'openid profile';
  if (!scopes.split(/\s+/).includes('openid')) throw new Error('OIDC_SCOPES must include openid');

  return {
    providerName: readProviderName(),
    issuer: readUrl('OIDC_ISSUER', values.OIDC_ISSUER),
    clientId: values.OIDC_CLIENT_ID,
    clientSecret: values.OIDC_CLIENT_SECRET,
    redirectUri: `${publicUrl.origin}${CALLBACK_PATH}`,
    origin: publicUrl.origin,
    scopes,
    defaultGroup: values.OIDC_DEFAULT_GROUP,
    sessionTtlMs: readSessionTtlMs(),
  };
};

export interface SignInOffer {
  readonly providerName: string;
  readonly startUrl: string;
}

// What the sign-in page offers; null unless OIDC sign-in is on. The start URL is
// absolute because the attempt's cookie belongs to one origin: starting from
// another name of the same server would strand the callback without it.
//
// Once it is on, broken settings are still offered. Following the offer is what
// reports them, on the sign-in page and in the log, where a deployment has no
// startup check.
export const readSignInOffer = (): SignInOffer | null => {
  if (enabledSetting() !== 'true') return null;
  let config: OidcConfig | null;
  try {
    config = readOidcConfig();
  } catch {
    return { providerName: readProviderName(), startUrl: OIDC_START_PATH };
  }
  return config && { providerName: config.providerName, startUrl: `${config.origin}${OIDC_START_PATH}` };
};

// Lets a long-running server refuse to start on settings that would otherwise
// only fail once someone tries to sign in.
export const assertSignInConfiguration = (): void => {
  readOidcConfig();
};
