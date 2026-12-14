import { parseServerSecret, serverSecretBytes } from '../server-secret.ts';
import type { StoredOpenAIResponsesItem } from '../types.ts';
import {
  createPolyHasher,
  derivePolyHashKey,
  finalizePolyHashHex,
  formatPolyHashDigestHex,
  hashUtf8String,
  parsePolyHashDigestHex,
  type PolyHashDigest,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  writeCanonicalJson,
  writeJsonStringContent,
  type ExternalBlobRef,
  type IncrementalJsonHashCheckpoint,
  type IncrementalJsonHasher,
  type IncrementalJsonHashStream,
} from '@floway-dev/protocols/common';

// Single KDF domain shared across all per-API-key keyed LazyText JSON hashes
// (stored item/payload hashes and upstream Responses prefix chains) so spilled
// blob digests combine in O(1) without re-reading external files.
const RESPONSES_POLY_HASH_DOMAIN = 'floway:egress-prefix:v2';
const JSON_HASH_DOMAIN_PREFIX = 'floway:responses-json:v2\n';
const HASH_OUTPUT_PREFIX = 'v2:';

export interface OpenAIResponsesContentHasher {
  readonly incrementalJsonHasher: IncrementalJsonHasher;
  hashJson(value: unknown): string;
  assertSameItem(expected: StoredOpenAIResponsesItem, actual: StoredOpenAIResponsesItem): void;
}

export interface OpenAIResponsesSpillHasher {
  digestBase64(base64: string): string;
  digestUtf8JsonEscaped(text: string): {
    readonly jsonEscapedByteLength: number;
    readonly jsonEscapedHash: string;
  };
}

export interface InternalOpenAIResponsesHasher extends OpenAIResponsesContentHasher, OpenAIResponsesSpillHasher {}

const toCheckpoint = (digest: PolyHashDigest): IncrementalJsonHashCheckpoint =>
  digest as unknown as IncrementalJsonHashCheckpoint;

const fromCheckpoint = (checkpoint: IncrementalJsonHashCheckpoint): PolyHashDigest =>
  checkpoint as unknown as PolyHashDigest;

const createIncrementalJsonHasher = (key: PolyHashKey): IncrementalJsonHasher => ({
  create(initial?: IncrementalJsonHashCheckpoint): IncrementalJsonHashStream {
    const hasher = createPolyHasher(key, initial === undefined ? undefined : fromCheckpoint(initial));
    return {
      writeText(text: string) {
        hasher.updateUtf8String(text);
      },
      writeBlob(blob: ExternalBlobRef) {
        if (blob.jsonEscapedHash === undefined) {
          throw new Error(`ExternalBlobRef ${blob.fileKey} has no precomputed jsonEscapedHash`);
        }
        hasher.updateDigest(parsePolyHashDigestHex(blob.jsonEscapedHash, blob.jsonEscapedByteLength));
      },
      writeCheckpoint(checkpoint: IncrementalJsonHashCheckpoint) {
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
  finalize(checkpoint: IncrementalJsonHashCheckpoint) {
    return `${HASH_OUTPUT_PREFIX}${finalizePolyHashHex(key, fromCheckpoint(checkpoint))}`;
  },
});

export const validateStoredOpenAIResponsesBlobHash = (
  hex: string,
  jsonEscapedByteLength: number,
): void => {
  parsePolyHashDigestHex(hex, jsonEscapedByteLength);
};

export const createInternalOpenAIResponsesHasher = (
  serverSecret: string,
): InternalOpenAIResponsesHasher => {
  const key = derivePolyHashKey(serverSecretBytes(parseServerSecret(serverSecret)), RESPONSES_POLY_HASH_DOMAIN);
  const incrementalJsonHasher = createIncrementalJsonHasher(key);

  const hashJson = (value: unknown): string => {
    const stream = incrementalJsonHasher.create();
    stream.writeText(JSON_HASH_DOMAIN_PREFIX);
    writeCanonicalJson(value, stream);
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
      || hashJson(expected.payload) !== hashJson(actual.payload)
    ) {
      throw new Error(`OpenAI Responses item id collision: ${expected.id}`);
    }
  };

  return {
    incrementalJsonHasher,
    hashJson,
    assertSameItem,
    digestBase64(base64: string): string {
      return formatPolyHashDigestHex(hashUtf8String(key, base64));
    },
    digestUtf8JsonEscaped(text: string): { readonly jsonEscapedByteLength: number; readonly jsonEscapedHash: string } {
      const hasher = createPolyHasher(key);
      writeJsonStringContent(text, chunk => {
        hasher.updateUtf8String(chunk);
      });
      const digest = hasher.digest();
      return {
        jsonEscapedByteLength: digest.byteLength,
        jsonEscapedHash: formatPolyHashDigestHex(digest),
      };
    },
  };
};

export const createOpenAIResponsesContentHasher = (
  serverSecret: string,
): OpenAIResponsesContentHasher => {
  const internal = createInternalOpenAIResponsesHasher(serverSecret);
  return {
    incrementalJsonHasher: internal.incrementalJsonHasher,
    hashJson: internal.hashJson,
    assertSameItem: internal.assertSameItem,
  };
};
