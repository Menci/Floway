import { sha256 } from '@noble/hashes/sha2.js';
import { v4, v7 } from 'uuid';

import {
  containsLazyText,
  jsonByteChunks,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';
import { jsonReplayableBody } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

const sha256Json = (value: unknown, prefix = ''): Uint8Array => {
  const hash = sha256.create();
  if (prefix.length > 0) hash.update(textEncoder.encode(prefix));
  for (const chunk of jsonByteChunks(value)) hash.update(chunk);
  return hash.digest();
};

const sha256JsonAsync = async (
  value: unknown,
  prefix: string,
  fileStore?: LazyTextBlobStore,
): Promise<Uint8Array> => {
  if (!containsLazyText(value)) return sha256Json(value, prefix);
  const hash = sha256.create();
  if (prefix.length > 0) hash.update(textEncoder.encode(prefix));
  const reader = jsonReplayableBody(value, fileStore).open().getReader();
  try {
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      if (chunk.byteLength > 0) hash.update(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return hash.digest();
};

// Format SHA-256 digests as UUIDv4-shaped opaque identifiers for Floway-owned
// stable ids where we intentionally do not mimic Codex's random persisted device id.
const digestUuid = (digest: Uint8Array): string => v4({ random: digest });

export const sha256JsonUuid = (value: unknown, prefix: string): string =>
  digestUuid(sha256Json(value, prefix));

export const sha256JsonUuidAsync = async (
  value: unknown,
  prefix: string,
  fileStore?: LazyTextBlobStore,
): Promise<string> => digestUuid(await sha256JsonAsync(value, prefix, fileStore));

export const uuidV7 = (): string => v7();
