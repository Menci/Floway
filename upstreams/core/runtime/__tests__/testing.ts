import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type {
  UpstreamModel,
  UpstreamOptionOverrides,
  UpstreamOptionValues,
  UpstreamRuntimeRepo,
  UpstreamServices,
  UpstreamSnapshot,
} from '../src/index.ts';
import type { UpstreamResponsesSessionStore } from '../src/responses-session.ts';
import { directFetcher } from '@floway-dev/http';
import type { ExternalBlobRef } from '@floway-dev/json-shared';
import type {
  IncrementalByteHasher,
  IncrementalHashCheckpoint,
  IncrementalHashStream,
} from '@floway-dev/protocols/openai-responses';

export { OAuthRefreshTimeoutError } from '../src/oauth.ts';
export type { UpstreamPipelineRequest } from '../src/pipeline/space.ts';
export {
  createDefaultMockUpstreamRegistrations,
  createMockHttpPipelines,
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
  withMockUpstreamRegistrations,
  type MockModelListItem,
  type MockUpstreamConfig,
  type MockUpstreamRegistrationOptions,
} from './mock-upstream.ts';
export { upstreamMetricIdentityKey, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

export const STUB_UPSTREAM_OPTIONS: UpstreamOptionValues = {
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesWebSearch: 'native',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentWebSearch: 'native',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesPersistentEffort: { preset: 'off' },
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  streamItemSerialization: 'auto',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  vendorDialect: 'standard',
};

export const stubUpstreamOptions = (overrides: UpstreamOptionOverrides = {}): UpstreamOptionValues => ({
  ...STUB_UPSTREAM_OPTIONS,
  ...overrides,
});

export const stubUpstreamRuntimeRepo = (overrides: Partial<UpstreamRuntimeRepo> = {}): UpstreamRuntimeRepo => ({
  recordUpstreamMetric: overrides.recordUpstreamMetric ?? (async () => {}),
  upstreams: overrides.upstreams ?? {
    getById: async () => null,
    saveState: async () => {},
  },
});

export const stubUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'test-upstream',
  kind: 'custom',
  version: 1,
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

// A caller-scoped session store that remembers nothing; for tests that only need
// the keyed hasher the host hands to upstreams.
export const stubUpstreamResponsesSession = (secret = 'test-secret'): UpstreamResponsesSessionStore => ({
  prefixHasher: stubIncrementalByteHasher(secret),
  lookupLongestPrefix: async () => null,
  upsert: async () => {},
  deleteAncestors: async () => 0,
});

export const stubUpstreamServices = (
  overrides: Partial<Pick<UpstreamServices, 'http' | 'repo' | 'responsesSession' | 'fileStore'>> = {},
) => ({
  http: overrides.http ?? { fetcher: () => directFetcher },
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.responsesSession !== undefined ? { responsesSession: overrides.responsesSession } : {}),
  ...(overrides.fileStore !== undefined ? { fileStore: overrides.fileStore } : {}),
});

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: STUB_UPSTREAM_OPTIONS,
  ...overrides,
});

const stubTextEncoder = new TextEncoder();

const concatByteChunks = (chunks: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const stubIncrementalByteHasher = (
  secret = 'test-secret',
): IncrementalByteHasher => {
  const secretBytes = stubTextEncoder.encode(secret);
  const finalizeBytes = (bytes: Uint8Array): string =>
    `v3:${bytesToHex(hmac(sha256, secretBytes, bytes))}`;

  return {
    create(initial?: IncrementalHashCheckpoint): IncrementalHashStream {
      const chunks: Uint8Array[] = initial === undefined ? [] : [initial as unknown as Uint8Array];
      return {
        writeBytes(bytes: Uint8Array) {
          if (bytes.byteLength > 0) chunks.push(bytes.slice());
        },
        writeUtf8(text: string) {
          if (text.length > 0) chunks.push(stubTextEncoder.encode(text));
        },
        writeBlob(blob: ExternalBlobRef) {
          if (blob.textHash === undefined) {
            throw new Error(`ExternalBlobRef ${blob.fileKey} has no precomputed textHash`);
          }
          chunks.push(stubTextEncoder.encode(blob.textHash));
        },
        writeCheckpoint(checkpoint: IncrementalHashCheckpoint) {
          const bytes = checkpoint as unknown as Uint8Array;
          if (bytes.byteLength > 0) chunks.push(bytes);
        },
        checkpoint() {
          return concatByteChunks(chunks) as unknown as IncrementalHashCheckpoint;
        },
        finalize() {
          return finalizeBytes(concatByteChunks(chunks));
        },
      };
    },
    finalize(checkpoint: IncrementalHashCheckpoint) {
      return finalizeBytes(checkpoint as unknown as Uint8Array);
    },
  };
};
