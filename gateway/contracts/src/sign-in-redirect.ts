import { SINGLE_SIGN_ON_ERROR_PARAM } from './single-sign-on.ts';

const DUMMY_ORIGIN = 'http://floway.invalid';
const textEncoder = new TextEncoder();

// Caps serialized length so the path fits comfortably inside the encrypted
// OIDC sign-in transaction cookie alongside state, nonce, and PKCE fields.
export const MAX_RETURN_TO_BYTES = 2048;

export const RETURN_TO_PARAM = 'return_to';

const hasControlChar = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

// Accepts only in-app `/dashboard` paths (with optional search and hash) so
// callers cannot be steered to external origins, auth loops, or gateway routes.
export const parseReturnTo = (raw: string | null | undefined): string | null => {
  if (typeof raw !== 'string' || raw === '' || raw.trim() !== raw) return null;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null;
  if (hasControlChar(raw)) return null;
  if (!URL.canParse(raw, DUMMY_ORIGIN)) return null;

  const parsed = new URL(raw, DUMMY_ORIGIN);
  if (parsed.origin !== DUMMY_ORIGIN) return null;
  if (parsed.pathname !== '/dashboard' && !parsed.pathname.startsWith('/dashboard/')) return null;

  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (textEncoder.encode(normalized).length > MAX_RETURN_TO_BYTES) return null;
  return normalized;
};

export const signInPath = (options?: {
  readonly returnTo?: string | null | undefined;
  readonly ssoError?: string | null | undefined;
}): string => {
  const params = new URLSearchParams();
  if (options?.ssoError) params.set(SINGLE_SIGN_ON_ERROR_PARAM, options.ssoError);
  const returnTo = parseReturnTo(options?.returnTo);
  if (returnTo !== null) params.set(RETURN_TO_PARAM, returnTo);
  const search = params.toString();
  return search === '' ? '/' : `/?${search}`;
};
