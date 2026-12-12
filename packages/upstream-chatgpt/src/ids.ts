import { sha256 } from '@noble/hashes/sha2.js';
import { v4, v7 } from 'uuid';

import { jsonByteChunks } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

const sha256Json = (value: unknown, prefix = ''): Uint8Array => {
  const hash = sha256.create();
  if (prefix.length > 0) hash.update(textEncoder.encode(prefix));
  for (const chunk of jsonByteChunks(value)) hash.update(chunk);
  return hash.digest();
};

// Format SHA-256 digests as UUIDv4-shaped opaque identifiers for Floway-owned
// stable ids where we intentionally do not mimic Codex's random persisted device id.
const digestUuid = (digest: Uint8Array): string => v4({ random: digest });

export const sha256JsonUuid = (value: unknown, prefix: string): string =>
  digestUuid(sha256Json(value, prefix));

export const uuidV7 = (): string => v7();
