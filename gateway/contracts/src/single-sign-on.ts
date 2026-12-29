export const SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH = 64;
export const SINGLE_SIGN_ON_SESSION_MAX_HOURS = 365 * 24;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type SignInUrlError = 'invalid' | 'https-required';

export const parseSignInUrl = (raw: string): { url: URL; error: null } | { url: null; error: SignInUrlError } => {
  const value = raw.trim();
  if (!URL.canParse(value)) return { url: null, error: 'invalid' };
  const url = new URL(value);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    return { url, error: null };
  }
  return { url: null, error: 'https-required' };
};

export const normalizeSingleSignOnOrigin = (raw: string): string => raw.trim().replace(/\/$/, '');

export const parseSingleSignOnPublicOrigin = (
  raw: string,
): { origin: string; error: null } | { origin: null; error: SignInUrlError | 'origin-only' } => {
  const normalized = normalizeSingleSignOnOrigin(raw);
  const parsed = parseSignInUrl(normalized);
  if (parsed.error !== null) return { origin: null, error: parsed.error };
  if (normalized !== parsed.url.origin) return { origin: null, error: 'origin-only' };
  return { origin: parsed.url.origin, error: null };
};

export const hasOpenIdScope = (scopes: string): boolean => scopes.trim().split(/\s+/).includes('openid');
