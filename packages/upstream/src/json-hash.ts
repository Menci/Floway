import { stringifyChunked } from '@discoveryjs/json-ext';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const sha256Json = (value: unknown, prefix = ''): Uint8Array => {
  const hash = sha256.create();
  const encoder = new TextEncoder();
  if (prefix !== '') hash.update(encoder.encode(prefix));
  for (const chunk of stringifyChunked(value)) hash.update(encoder.encode(chunk));
  return hash.digest();
};

export const sha256JsonHex = (value: unknown, prefix = ''): string =>
  bytesToHex(sha256Json(value, prefix));
