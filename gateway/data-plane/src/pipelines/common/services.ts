import type { OutboundWebSocketDispatchTarget } from './lib/outbound-websocket.ts';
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
import type {
  CompiledPipeline,
  Result,
  Stream,
  StreamReader,
} from '@floway-dev/pipeline';
import type { ExternalResourceFetcher, FileStore, ImageProcessor } from '@floway-dev/platform';
import type { IncrementalByteHasher } from '@floway-dev/protocols/openai-responses';
import {
  createUpstreamRuntimeRepo,
  type GracefulInterruptControl,
  type HttpCapture,
  type OperationError,
  type OperationOk,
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
  readonly clientSignal: AbortSignal;
  readonly onClientDisconnectRetained?: () => (() => Promise<void>) | void;
  readonly onAfterDrain?: (cleanup: () => Promise<void>) => void;
  readonly evictMismatchedOutboundWebSocket?: (target: OutboundWebSocketDispatchTarget) => Promise<void>;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly withUpstreamKind?: <T>(kind: string, fn: () => Promise<T>) => Promise<T>;
  readonly subRequestServices: () => GatewayServices;
}

export type ReauthenticateResult =
  | { readonly ok: true; readonly auth: GatewayAuth }
  | { readonly ok: false; readonly failure: AuthFailure };

export type ExecuteWebSocketTurn = <
  Req,
  TEvent,
  TStreamErr,
  TOpErr extends OperationError<unknown>,
>(
  pipeline: CompiledPipeline<
    Req,
    { readonly response: Result<OperationOk<Stream<TEvent, TStreamErr>>, TOpErr> },
    GatewayServices
  >,
  request: NoInfer<Req>,
  handlers: {
    readonly onError: (error: TOpErr) => void;
    readonly onStream: (
      reader: StreamReader<TEvent, TStreamErr>,
      turnControl: {
        readonly abort: () => void;
        readonly retained: boolean;
      },
    ) => Promise<void>;
  },
) => Promise<void>;

export interface WebSocketTurnHandle {
  readonly services: GatewayServices;
  readonly execute: ExecuteWebSocketTurn;
  readonly finish: (options?: {
    readonly dumpStatus?: number;
    readonly onAllTurnsDrained?: () => Promise<void>;
  }) => void;
}

export interface GatewayWebSocketServices {
  readonly reauthenticate: () => Promise<ReauthenticateResult>;
  readonly fileStore: FileStore;
  readonly onAfterDrain: (cleanup: () => Promise<void>) => void;
  readonly openTurn: (options: {
    readonly auth: GatewayAuth;
    readonly startedAt: number;
    readonly fileStore?: FileStore;
    readonly gracefulInterrupt: GracefulInterruptControl;
  }) => WebSocketTurnHandle;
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
  readonly clientSignal: AbortSignal;
  readonly onClientDisconnectRetained?: () => (() => Promise<void>) | void;
  readonly onAfterDrain?: (cleanup: () => Promise<void>) => void;
  readonly gracefulInterrupt?: GracefulInterruptControl;
  readonly externalResourceFetcher?: ExternalResourceFetcher;
  readonly localWebSearch?: LocalWebSearchService;
  readonly withUpstreamKind?: <T>(kind: string, fn: () => Promise<T>) => Promise<T>;
}): GatewayServices => {
  const { auth, startedAt, runtimeLocation, bindings, dump, clientSignal } = options;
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
      clientSignal,
      ...(options.onAfterDrain !== undefined ? { onAfterDrain: options.onAfterDrain } : {}),
      externalResourceFetcher,
      localWebSearch,
      ...(options.withUpstreamKind !== undefined ? { withUpstreamKind: options.withUpstreamKind } : {}),
    });

  return {
    auth,
    startedAt,
    runtimeLocation,
    http,
    repo: runtimeRepo,
    responsesSession: createScopedResponsesSessionStore(
      bindings.repo.upstreamResponsesState,
      auth.apiKey.id,
      () => responsesContentHasherFor(auth).incrementalHasher,
    ),
    ...(options.outboundWebSocket !== undefined
      ? {
          ws: options.outboundWebSocket.service,
          evictMismatchedOutboundWebSocket: options.outboundWebSocket.evictMismatched,
        }
      : {}),
    clientSignal,
    ...(options.onClientDisconnectRetained !== undefined
      ? { onClientDisconnectRetained: options.onClientDisconnectRetained }
      : {}),
    ...(options.onAfterDrain !== undefined
      ? { onAfterDrain: options.onAfterDrain }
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
