import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';

import type { OidcConfig } from './config.ts';
import { decodeCanonicalBase64url, encodeBase64url, encodeHex } from '@floway-dev/json-shared';

const TTL_SECONDS = 10 * 60;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export interface AuthorizationTransaction {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
}

export interface SignInTransaction extends AuthorizationTransaction {
  readonly returnTo: string | null;
}

interface SealedTransaction extends SignInTransaction {
  readonly expiresAt: number;
}

// Part of the sealing key, so opening a cookie proves that it holds a
// SealedTransaction. Raise the number whenever that shape changes: cookies of
// the previous release then fail to open, and the person starts again.
const SEAL_LABEL = 'floway/oidc-sign-in-transaction/2';

const utf8 = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);

const sealingKey = async (config: OidcConfig): Promise<CryptoKey> => {
  const secret = await crypto.subtle.importKey('raw', utf8(config.clientSecret), 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(SEAL_LABEL) },
    secret,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

// Named after the state, so attempts running in several tabs keep separate
// cookies and a callback finds its own.
const cookieName = async (state: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', utf8(state));
  return `floway_sign_in_${encodeHex(new Uint8Array(digest).subarray(0, 8))}`;
};

// Browsers refuse the __Host- prefix and, in part, Secure itself over plain
// http, which the settings admit only on a loopback address.
const cookieOptions = (config: OidcConfig): CookieOptions => ({
  path: '/',
  httpOnly: true,
  sameSite: 'Strict',
  ...(config.publicOrigin.startsWith('https:') ? { secure: true, prefix: 'host' as const } : {}),
});

export const storeTransaction = async (c: Context, config: OidcConfig, transaction: SignInTransaction): Promise<void> => {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealing: SealedTransaction = { ...transaction, expiresAt: Date.now() + TTL_SECONDS * 1000 };
  const plaintext = utf8(JSON.stringify(sealing));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealingKey(config), plaintext));
  const value = new Uint8Array(iv.length + sealed.length);
  value.set(iv);
  value.set(sealed, iv.length);
  setCookie(c, await cookieName(transaction.state), encodeBase64url(value), { ...cookieOptions(config), maxAge: TTL_SECONDS });
};

// Null covers every way the cookie can fail to vouch for this callback: absent,
// altered, sealed with another secret or label, or past its lifetime. The cookie is
// removed either way, since an attempt is finished once it has come back.
export const takeTransaction = async (c: Context, config: OidcConfig, state: string): Promise<SignInTransaction | null> => {
  const name = await cookieName(state);
  const options = cookieOptions(config);
  const value = options.prefix === undefined ? getCookie(c, name) : getCookie(c, name, options.prefix);
  if (value === undefined) return null;
  deleteCookie(c, name, options);

  const bytes = decodeCanonicalBase64url(value);
  if (bytes === null || bytes.length < IV_BYTES + GCM_TAG_BYTES) return null;
  const key = await sealingKey(config);

  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES) },
      key,
      bytes.subarray(IV_BYTES),
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'OperationError') return null;
    throw error;
  }
  const { expiresAt, ...transaction } = JSON.parse(new TextDecoder().decode(plaintext)) as SealedTransaction;
  return transaction.state === state && Date.now() < expiresAt ? transaction : null;
};
