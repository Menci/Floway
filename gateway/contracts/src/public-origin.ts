export const PASSKEY_NAME_MAX_LENGTH = 64;
export const PASSKEY_DEVICE_TYPES = ['singleDevice', 'multiDevice'] as const;
export type PasskeyDeviceType = (typeof PASSKEY_DEVICE_TYPES)[number];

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

// WHATWG URL normalizes every IPv4 literal (including integer/hex forms) to
// dotted decimal and brackets every IPv6 literal.
const isIpAddressHostname = (hostname: string): boolean =>
  hostname.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(hostname);

export type PasskeyOriginState =
  | { readonly ready: true; readonly origin: string; readonly rpId: string }
  | { readonly ready: false; readonly reason: 'missing' | 'ip-address' };

// WebAuthn requires RP IDs to be valid domain strings (including `localhost`),
// never raw IP literals such as `127.0.0.1` or `[::1]`.
// https://www.w3.org/TR/webauthn-3/#rp-id
export const describePasskeyOrigin = (publicOrigin: string | null): PasskeyOriginState => {
  if (publicOrigin === null) return { ready: false, reason: 'missing' };
  const parsed = parsePublicOrigin(publicOrigin);
  if (parsed.origin === null) return { ready: false, reason: 'missing' };
  const hostname = new URL(parsed.origin).hostname.toLowerCase();
  if (isIpAddressHostname(hostname)) return { ready: false, reason: 'ip-address' };
  return { ready: true, origin: parsed.origin, rpId: hostname };
};
