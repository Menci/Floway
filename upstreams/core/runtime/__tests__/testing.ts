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
  UpstreamWebSocketService,
} from '../src/index.ts';
import type { UpstreamResponsesSessionStore } from '../src/responses-session.ts';
import {
  directFetcher,
  isReplayableBody,
  readReplayableBody,
  type HttpHeaderLines,
  type WebSocketClientConnection,
  type WebSocketCloseInfo,
  type WebSocketMessage,
} from '@floway-dev/http';
import type { ExternalBlobRef } from '@floway-dev/json-shared';
import { unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';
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
  anthropicMessagesSafeguards: 'native',
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'native',
  emptyToolsToolChoiceNone: false,
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'native',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  onClientDisconnect: 'cancel',
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsCustomTools: 'native',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesPersistentEffort: { preset: 'off' },
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  forceBreakPrefixCache: false,
  mergeConsecutiveSameRole: false,
  minMaxTokens: 0,
  assistantPrefill: 'allow',
  budgetToEffortThresholds: { lowMax: 2048, mediumMax: 8192, highMax: 32768 },
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesThinkingModeTranslation: 'auto',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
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
  overrides: Partial<Pick<UpstreamServices, 'http' | 'ws' | 'attemptRetention' | 'gracefulInterrupt' | 'repo' | 'responsesSession' | 'fileStore'>> = {},
) => ({
  http: overrides.http ?? { fetcher: () => directFetcher },
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.ws !== undefined ? { ws: overrides.ws } : {}),
  ...(overrides.attemptRetention !== undefined ? { attemptRetention: overrides.attemptRetention } : {}),
  ...(overrides.gracefulInterrupt !== undefined ? { gracefulInterrupt: overrides.gracefulInterrupt } : {}),
  ...(overrides.responsesSession !== undefined ? { responsesSession: overrides.responsesSession } : {}),
  ...(overrides.fileStore !== undefined ? { fileStore: overrides.fileStore } : {}),
});

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'generation',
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

export interface TestWebSocketDialAttempt {
  readonly connectionKey: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly rawHeaders: HttpHeaders;
}

export interface TestWebSocketTurnController {
  readonly pushText: (text: string) => void;
  readonly closePeer: (info?: WebSocketCloseInfo) => void;
}

export const createTestWebSocketService = (options: {
  readonly responseHeaders?: HttpHeaderLines;
  readonly onDial?: (attempt: TestWebSocketDialAttempt) => void | Promise<void>;
  readonly onSend: (
    body: Record<string, unknown>,
    socket: TestWebSocketTurnController,
    attempt: TestWebSocketDialAttempt,
  ) => void;
}) => {
  const dials: TestWebSocketDialAttempt[] = [];
  const sentBodies: Record<string, unknown>[] = [];
  let active: {
    readonly connectionKey: string;
    readonly generation: number;
    readonly connection: WebSocketClientConnection;
    state: object | null;
  } | null = null;
  let nextGen = 1;
  const cooldowns = new Map<string, number>();

  const service: UpstreamWebSocketService = {
    peekState: key => (
      active?.connectionKey === key && active.connection.isOpen ? active.state : null
    ),
    activeGeneration: key => (
      active?.connectionKey === key && active.connection.isOpen ? active.generation : null
    ),
    isHttpFallbackCoolingDown: key => (cooldowns.get(key) ?? 0) > Date.now(),
    markHttpFallbackCooldown: (key, ms) => { cooldowns.set(key, Date.now() + ms); },
    acquire: async input => {
      if (active !== null && active.connectionKey === input.connectionKey && active.connection.isOpen) {
        const entry = active;
        return {
          connection: entry.connection,
          reused: true,
          discard: async () => {
            if (active?.generation === entry.generation) active = null;
            await entry.connection.close();
          },
        };
      }
      if (active !== null) {
        const prev = active;
        active = null;
        await prev.connection.close();
      }

      const attempt: TestWebSocketDialAttempt = {
        connectionKey: input.connectionKey,
        url: input.url,
        headers: input.headers.map(([k, v]) => [k, unwrapSecret(v)] as const),
        rawHeaders: input.headers,
      };
      dials.push(attempt);
      await options.onDial?.(attempt);

      let controller!: ReadableStreamDefaultController<WebSocketMessage>;
      let open = true;
      let closeInfo: WebSocketCloseInfo | null = null;
      let resolveClosed!: (info: WebSocketCloseInfo) => void;
      const closed = new Promise<WebSocketCloseInfo>(resolve => { resolveClosed = resolve; });
      const finish = (info: WebSocketCloseInfo): void => {
        if (!open) return;
        open = false;
        closeInfo = info;
        resolveClosed(info);
        try { controller.close(); } catch { /* already closed */ }
      };

      const turnController: TestWebSocketTurnController = {
        pushText: text => controller.enqueue({ kind: 'text', text }),
        closePeer: (info = { code: 1006, reason: 'eof', wasClean: false }) => finish(info),
      };

      const connection: WebSocketClientConnection = {
        responseHeaders: options.responseHeaders ?? [],
        readable: new ReadableStream<WebSocketMessage>({ start(c) { controller = c; } }),
        async sendText(payload) {
          if (!open) throw new Error('WebSocket closed');
          const text = typeof payload === 'string'
            ? payload
            : isReplayableBody(payload)
              ? new TextDecoder().decode(await readReplayableBody(payload))
              : await new Response(payload).text();
          const parsed = JSON.parse(text) as Record<string, unknown>;
          sentBodies.push(parsed);
          options.onSend(parsed, turnController, attempt);
        },
        async sendBinary() {},
        get isOpen() { return open; },
        get closeInfo() { return closeInfo; },
        closed,
        async close(code = 1000, reason = '') { finish({ code, reason, wasClean: true }); },
        async abort(reason?: unknown) { finish({ code: 1011, reason: String(reason ?? ''), wasClean: false }); },
      };

      const generation = nextGen++;
      const entry = { connectionKey: input.connectionKey, generation, connection, state: null };
      active = entry;
      return {
        connection,
        reused: false,
        discard: async () => {
          if (active?.generation === generation) active = null;
          await connection.close();
        },
      };
    },
    setState: (gen, state) => {
      if (active?.generation === gen) active.state = state;
    },
    clearState: key => {
      if (active?.connectionKey === key) active.state = null;
    },
    discardActive: async key => {
      if (active === null || active.connectionKey !== key) return;
      const prev = active;
      active = null;
      await prev.connection.close();
    },
  };

  return { service, dials, sentBodies, currentState: () => active?.state ?? null };
};
