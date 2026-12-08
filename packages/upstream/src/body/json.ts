import { stringifyChunked } from '@discoveryjs/json-ext';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const textEncoder = new TextEncoder();

export function* jsonByteChunks(value: unknown): Generator<Uint8Array> {
  for (const chunk of stringifyChunked(value)) {
    yield textEncoder.encode(chunk);
  }
}

export const encodeJsonBody = (value: unknown): Uint8Array => {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (const chunk of jsonByteChunks(value)) {
    if (chunk.byteLength === 0) continue;
    chunks.push(chunk);
    totalLength += chunk.byteLength;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const sha256Json = (value: unknown, prefix = ''): Uint8Array => {
  const hash = sha256.create();
  if (prefix !== '') hash.update(textEncoder.encode(prefix));
  for (const chunk of jsonByteChunks(value)) hash.update(chunk);
  return hash.digest();
};

export const sha256JsonHex = (value: unknown, prefix = ''): string =>
  bytesToHex(sha256Json(value, prefix));
