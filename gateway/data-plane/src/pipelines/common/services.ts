import type { OutboundWebSocketDispatchTarget } from './lib/outbound-websocket.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import {
  createOnDemandDialFactory,
  type SharedProxyCatalog,
} from '@floway-dev/gateway-dial';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  createOpenAIResponsesContentHasher,
  type ApiKey,
  type OpenAIResponsesContentHasher,
  type Repo,
  type UpstreamResponsesStateBackend,
  type User,
} from '@floway-dev/gateway-repo';
import type { AuthFailure, GatewayRuntimeBindings } from '@floway-dev/gateway-runtime';
import { createLocalWebSearchService, type LocalWebSearchService } from '@floway-dev/gateway-web-search';
import type { Fetcher } from '@floway-dev/http';
import type { ExternalResourceFetcher, FileStore, ImageProcessor } from '@floway-dev/platform';
import type { IncrementalByteHasher } from '@floway-dev/protocols/openai-responses';
import {
  createUpstreamRuntimeRepo,
  type GracefulInterruptControl,
  type HttpCapture,
  type UpstreamHttpService,
  type UpstreamResponsesSessionStore,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamWebSocketService,
} from '@floway-dev/upstream';

// Per-auth content hasher cache so a parent request and its `subRequestServices()`
// share one precomputed key table while releasing secret-derived state when the
// request finishes.
const responsesContentHasherCache = new WeakMap<GatewayAuth, OpenAIResponsesContentHasher>();

export const responsesContentHasherFor = (auth: GatewayAuth): OpenAIResponsesContentHasher => {
  let hasher = responsesContentHasherCache.get(auth);
  if (hasher === undefined) {
    hasher = createOpenAIResponsesContentHasher(auth.apiKey.serverSecret);
    responsesContentHasherCache.set(auth, hasher);
  }
  return hasher;
};

const createScopedResponsesSessionStore = (
  backend: UpstreamResponsesStateBackend,
  apiKeyId: string,
  getPrefixHasher: () => IncrementalByteHasher,
): UpstreamResponsesSessionStore => ({
  get prefixHasher() {
    return getPrefixHasher();
  },
  lookupLongestPrefix: (upstreamId, candidateHashesDesc, nowMs) =>
    backend.lookupLongestPrefix(upstreamId, apiKeyId, candidateHashesDesc, nowMs),
  upsert: record =>
    backend.upsert({ ...record, apiKeyId }),
  deleteAncestors: (upstreamId, prefixHash) =>
    backend.deleteAncestors(upstreamId, apiKeyId, prefixHash),
});

export interface GatewayAuth {
  readonly user: User;
  readonly apiKey: ApiKey;
  readonly upstreamIds: readonly string[] | null;
  readonly clientSettings: ResolvedClientSettings;
}

export type DataPlaneWithUpstreamKind = <T>(
  kind: string,
  bindings: Pick<GatewayRuntimeBindings, 'repo' | 'fileStore'>,
  fn: () => Promise<T>,
) => Promise<T>;

export interface GatewayServices extends UpstreamServices {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly gatewayRepo: Repo;
  readonly fileStore: FileStore;
  readonly imageProcessor: ImageProcessor;
  readonly dump: DumpAccumulator | null;
  readonly evictMismatchedOutboundWebSocket?: (target: OutboundWebSocketDispatchTarget) => Promise<void>;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly withUpstreamKind?: <T>(kind: string, fn: () => Promise<T>) => Promise<T>;
  // Set when an operator tries a model out: the only candidate, enabled or not.
  // The request is no client's, so it is not metered.
  readonly trial?: GatewayModelCandidate;
  readonly subRequestServices: () => GatewayServices;
}

export type ReauthenticateResult =
  | { readonly ok: true; readonly auth: GatewayAuth }
  | { readonly ok: false; readonly failure: AuthFailure };

export interface GatewayWebSocketServices {
  readonly reauthenticate: () => Promise<ReauthenticateResult>;
  readonly createTurnServices: (options: {
    readonly auth: GatewayAuth;
    readonly requestBytes: Uint8Array;
    readonly startedAt: number;
    readonly gracefulInterrupt: GracefulInterruptControl;
  }) => GatewayServices;
  readonly persistTurnDump: (
    dump: DumpAccumulator,
    status: number,
    headers?: ReadonlyArray<readonly [string, string]>,
  ) => void;
}

export const createGatewayServices = (options: {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly bindings: GatewayRuntimeBindings;
  readonly dump: DumpAccumulator | null;
  readonly httpCapture?: HttpCapture;
  readonly sharedProxyCatalog?: SharedProxyCatalog;
  readonly outboundWebSocket?: {
    readonly service: UpstreamWebSocketService;
    readonly evictMismatched: (target: OutboundWebSocketDispatchTarget) => Promise<void>;
  };
  readonly gracefulInterrupt?: GracefulInterruptControl;
  readonly externalResourceFetcher?: ExternalResourceFetcher;
  readonly localWebSearch?: LocalWebSearchService;
  readonly withUpstreamKind?: <T>(kind: string, fn: () => Promise<T>) => Promise<T>;
  readonly trial?: GatewayModelCandidate;
}): GatewayServices => {
  const { auth, startedAt, runtimeLocation, bindings, dump } = options;
  const runtimeRepo = createUpstreamRuntimeRepo(bindings.repo);
  const capture = options.httpCapture ?? dump?.httpCapture;

  const dialFactory = createOnDemandDialFactory({
    repo: bindings.repo,
    runtimeLocation,
    ...(options.sharedProxyCatalog !== undefined ? { sharedProxyCatalog: options.sharedProxyCatalog } : {}),
  });

  const externalResourceFetcher = options.externalResourceFetcher ?? bindings.externalResourceFetcher;
  const localWebSearch = options.localWebSearch ?? createLocalWebSearchService({ repo: bindings.repo });

  const fetcher = (upstream: UpstreamSnapshot): Fetcher => dialFactory.fetcher(upstream);
  const http: UpstreamHttpService = capture === undefined
    ? { fetcher }
    : { fetcher, capture };

  const subRequestServices = (): GatewayServices =>
    createGatewayServices({
      auth,
      startedAt: Date.now(),
      runtimeLocation,
      bindings,
      // Sub-requests omit the parent dump collector so sub-request tokens and
      // errors do not pollute parent dump metadata, while still forwarding
      // outbound HTTP exchanges into the parent dump archive.
      dump: null,
      ...(capture !== undefined ? { httpCapture: capture } : {}),
      sharedProxyCatalog: dialFactory.sharedProxyCatalog,
      externalResourceFetcher,
      localWebSearch,
      ...(options.withUpstreamKind !== undefined ? { withUpstreamKind: options.withUpstreamKind } : {}),
      ...(options.trial !== undefined ? { trial: options.trial } : {}),
    });

  return {
    auth,
    startedAt,
    runtimeLocation,
    http,
    repo: runtimeRepo,
    // A trial has no conversation to continue, and its API key is not stored.
    ...(options.trial === undefined
      ? {
          responsesSession: createScopedResponsesSessionStore(
            bindings.repo.upstreamResponsesState,
            auth.apiKey.id,
            () => responsesContentHasherFor(auth).incrementalHasher,
          ),
        }
      : { trial: options.trial }),
    ...(options.outboundWebSocket !== undefined
      ? {
          ws: options.outboundWebSocket.service,
          evictMismatchedOutboundWebSocket: options.outboundWebSocket.evictMismatched,
        }
      : {}),
    ...(options.gracefulInterrupt !== undefined ? { gracefulInterrupt: options.gracefulInterrupt } : {}),
    gatewayRepo: bindings.repo,
    fileStore: bindings.fileStore,
    imageProcessor: bindings.imageProcessor,
    dump,
    externalResourceFetcher,
    localWebSearch,
    ...(options.withUpstreamKind !== undefined ? { withUpstreamKind: options.withUpstreamKind } : {}),
    subRequestServices,
  };
};
