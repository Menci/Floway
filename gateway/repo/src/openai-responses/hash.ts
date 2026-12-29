import { deriveServerSecretSubkey } from '../server-secret.ts';
import type { StoredOpenAIResponsesItem } from '../types.ts';
import type { ExternalBlobRef, ExternalBlobTextHasher } from '@floway-dev/json-shared';
import {
  createPolyHasher,
  derivePolyHashKey,
  finalizePolyHashHex,
  formatPolyHashDigestHex,
  hashBytes,
  hashUtf8String,
  parsePolyHashDigestHex,
  type PolyHashDigest,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  writeValueToHashStream,
  type IncrementalByteHasher,
  type IncrementalHashCheckpoint,
  type IncrementalHashStream,
} from '@floway-dev/protocols/openai-responses';

// Shared PolyHash KDF domain across stored item/payload hashes, spilled blob
// text digests, and upstream Responses prefix chains so external blobs combine
// in O(1) without re-reading stored files.
const RESPONSES_POLY_HASH_DOMAIN = 'floway:responses-content:v3';
// Leading `'f'` (0x66) stays disjoint from canonical value tags (0x00..0x07),
// separating single-value content hashes from upstream prefix chains.
const CANONICAL_HASH_DOMAIN_PREFIX = new TextEncoder().encode('floway:responses-canonical:v3\n');
const HASH_OUTPUT_PREFIX = 'v3:';

export interface OpenAIResponsesContentHasher {
  readonly incrementalHasher: IncrementalByteHasher;
  hashValue(value: unknown): string;
  assertSameItem(expected: StoredOpenAIResponsesItem, actual: StoredOpenAIResponsesItem): void;
  createBlobTextHasher(): ExternalBlobTextHasher;
}

export interface OpenAIResponsesSpillHasher {
  digestText(text: string): string;
  digestBytes(bytes: Uint8Array): string;
}

export interface InternalOpenAIResponsesHasher extends OpenAIResponsesContentHasher, OpenAIResponsesSpillHasher {}

const toCheckpoint = (digest: PolyHashDigest): IncrementalHashCheckpoint =>
  digest as unknown as IncrementalHashCheckpoint;

const fromCheckpoint = (checkpoint: IncrementalHashCheckpoint): PolyHashDigest =>
  checkpoint as unknown as PolyHashDigest;

const createIncrementalByteHasher = (key: PolyHashKey): IncrementalByteHasher => ({
  create(initial?: IncrementalHashCheckpoint): IncrementalHashStream {
    const hasher = createPolyHasher(key, initial === undefined ? undefined : fromCheckpoint(initial));
    return {
      writeBytes(bytes: Uint8Array) {
        hasher.updateBytes(bytes);
      },
      writeUtf8(text: string) {
        hasher.updateUtf8String(text);
      },
      writeBlob(blob: ExternalBlobRef) {
        if (blob.textHash === undefined) {
          throw new Error(`ExternalBlobRef ${blob.fileKey} has no precomputed textHash`);
        }
        hasher.updateDigest(parsePolyHashDigestHex(blob.textHash, blob.textByteLength));
      },
      writeCheckpoint(checkpoint: IncrementalHashCheckpoint) {
        hasher.updateDigest(fromCheckpoint(checkpoint));
      },
      checkpoint() {
        return toCheckpoint(hasher.digest());
      },
      finalize() {
        return `${HASH_OUTPUT_PREFIX}${finalizePolyHashHex(key, hasher.digest())}`;
      },
    };
  },
  finalize(checkpoint: IncrementalHashCheckpoint) {
    return `${HASH_OUTPUT_PREFIX}${finalizePolyHashHex(key, fromCheckpoint(checkpoint))}`;
  },
});

export const validateStoredOpenAIResponsesBlobHash = (
  hex: string,
  textByteLength: number,
): void => {
  parsePolyHashDigestHex(hex, textByteLength);
};

export const createInternalOpenAIResponsesHasher = (
  serverSecret: string,
): InternalOpenAIResponsesHasher => {
  const key = derivePolyHashKey(
    deriveServerSecretSubkey(serverSecret, 'responses-content'),
    RESPONSES_POLY_HASH_DOMAIN,
  );
  const incrementalHasher = createIncrementalByteHasher(key);

  const hashValue = (value: unknown): string => {
    const stream = incrementalHasher.create();
    stream.writeBytes(CANONICAL_HASH_DOMAIN_PREFIX);
    writeValueToHashStream(value, stream);
    return stream.finalize();
  };

  const assertSameItem = (
    expected: StoredOpenAIResponsesItem,
    actual: StoredOpenAIResponsesItem,
  ): void => {
    if (
      expected.id !== actual.id
      || expected.apiKeyId !== actual.apiKeyId
      || expected.itemHash !== actual.itemHash
      || (expected.payload !== actual.payload && hashValue(expected.payload) !== hashValue(actual.payload))
    ) {
      throw new Error(`OpenAI Responses item id collision: ${expected.id}`);
    }
  };

  const createBlobTextHasher = (): ExternalBlobTextHasher => {
    const hasher = createPolyHasher(key);
    return {
      updateUtf8(text: string): void {
        hasher.updateUtf8String(text);
      },
      updateBytes(bytes: Uint8Array): void {
        hasher.updateBytes(bytes);
      },
      digest(): string {
        return formatPolyHashDigestHex(hasher.digest());
      },
    };
  };

  return {
    incrementalHasher,
    hashValue,
    assertSameItem,
    createBlobTextHasher,
    digestText(text: string): string {
      return formatPolyHashDigestHex(hashUtf8String(key, text));
    },
    digestBytes(bytes: Uint8Array): string {
      return formatPolyHashDigestHex(hashBytes(key, bytes));
    },
  };
};

export const createOpenAIResponsesContentHasher = (
  serverSecret: string,
): OpenAIResponsesContentHasher => {
  const internal = createInternalOpenAIResponsesHasher(serverSecret);
  return {
    incrementalHasher: internal.incrementalHasher,
    hashValue: internal.hashValue,
    assertSameItem: internal.assertSameItem,
    createBlobTextHasher: internal.createBlobTextHasher,
  };
};
