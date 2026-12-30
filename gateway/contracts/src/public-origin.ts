const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type SignInUrlError = 'invalid' | 'https-required';
export type PublicOriginError = SignInUrlError | 'origin-only';

export const parseSignInUrl = (raw: string): { url: URL; error: null } | { url: null; error: SignInUrlError } => {
  const value = raw.trim();
  if (!URL.canParse(value)) return { url: null, error: 'invalid' };
  const url = new URL(value);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    return { url, error: null };
  }
  return { url: null, error: 'https-required' };
};

export const normalizePublicOrigin = (raw: string): string => raw.trim().replace(/\/$/, '');

export const parsePublicOrigin = (
  raw: string,
): { origin: string; error: null } | { origin: null; error: PublicOriginError } => {
  const normalized = normalizePublicOrigin(raw);
  const parsed = parseSignInUrl(normalized);
  if (parsed.error !== null) return { origin: null, error: parsed.error };
  if (normalized !== parsed.url.origin) return { origin: null, error: 'origin-only' };
  return { origin: parsed.url.origin, error: null };
};
