import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { decodeHex, encodeHex } from '@floway-dev/protocols/common';

// Closed set of cryptographic purposes allowed to derive subkeys from an
// API key's root `serverSecret`. Adding a new domain requires registering it
// here so every consumer stays domain-separated and auditable in one place.
export type ServerSecretDomain =
  | 'affinity'
  | 'responses-content'
  | 'sidecar';

const SERVER_SECRET_SUBKEY_BYTES = 32;
const textEncoder = new TextEncoder();
const SERVER_SECRET_HKDF_SALT = textEncoder.encode('floway:server-secret:v1');

const SERVER_SECRET_DOMAIN_INFO: Readonly<Record<ServerSecretDomain, Uint8Array>> = {
  affinity: textEncoder.encode('floway:server-secret:subkey:v1:affinity'),
  'responses-content': textEncoder.encode('floway:server-secret:subkey:v1:responses-content'),
  sidecar: textEncoder.encode('floway:server-secret:subkey:v1:sidecar'),
};

export const parseServerSecret = (value: unknown, field = 'serverSecret'): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new TypeError(`${field} must be exactly 64 lowercase hexadecimal characters`);
  }
  return value;
};

// Derives a 256-bit domain-separated subkey from a validated root
// `serverSecret` via RFC 5869 HKDF-SHA256 so raw root bytes are never used
// directly or shared across cryptographic primitives.
export const deriveServerSecretSubkey = (
  value: unknown,
  domain: ServerSecretDomain,
  field = 'serverSecret',
): Uint8Array<ArrayBuffer> => {
  if (!Object.hasOwn(SERVER_SECRET_DOMAIN_INFO, domain)) {
    throw new RangeError(`Unknown serverSecret domain: ${String(domain)}`);
  }
  const ikm = decodeHex(parseServerSecret(value, field));
  const subkey = hkdf(sha256, ikm, SERVER_SECRET_HKDF_SALT, SERVER_SECRET_DOMAIN_INFO[domain], SERVER_SECRET_SUBKEY_BYTES);
  return new Uint8Array(subkey);
};

export const generateServerSecret = (): string =>
  encodeHex(crypto.getRandomValues(new Uint8Array(32)));
