import { parsePublicOrigin } from './public-origin.ts';

export const PASSKEY_NAME_MAX_LENGTH = 64;
export const PASSKEY_DEVICE_TYPES = ['singleDevice', 'multiDevice'] as const;
export type PasskeyDeviceType = (typeof PASSKEY_DEVICE_TYPES)[number];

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
