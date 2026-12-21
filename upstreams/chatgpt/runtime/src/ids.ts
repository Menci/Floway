import { parse, v4, v5, v7 } from 'uuid';

import { writeValueToHashStream, type IncrementalByteHasher } from '@floway-dev/protocols/openai-responses';

const textEncoder = new TextEncoder();

// Fixed namespace and hash domain keep session ids distinct from every other
// value the caller's keyed hasher produces.
const SESSION_ID_NAMESPACE = '3f6d8a52-91b4-4c0e-8d2a-7e5b0c1f9a64';
const SESSION_ID_HASH_DOMAIN = textEncoder.encode('floway:chatgpt-session-id:v1\n');

// A stable UUIDv4-shaped opaque id for stateless callers that replay their
// history, where we intentionally do not mimic Codex's random persisted ids.
// The caller's keyed PolyHash combines `LazyText` blobs through their stored
// digests, so spilled and inline text of the same content give the same id and
// no blob is read.
export const contentSessionId = (hasher: IncrementalByteHasher, value: unknown): string => {
  const stream = hasher.create();
  stream.writeBytes(SESSION_ID_HASH_DOMAIN);
  writeValueToHashStream(value, stream);
  return v4({ random: parse(v5(stream.finalize(), SESSION_ID_NAMESPACE)) });
};

export const uuidV7 = (): string => v7();
