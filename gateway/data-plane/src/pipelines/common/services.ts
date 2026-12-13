import type { ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import {
  createOnDemandFetcherFactory,
  type SharedProxyCatalog,
} from '@floway-dev/gateway-dial';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  createUpstreamRuntimeRepo,
  serverSecretBytes,
  type ApiKey,
  type Repo,
  type StoredOpenAIResponsesItem,
  type UpstreamResponsesStateBackend,
  type User,
} from '@floway-dev/gateway-repo';
import type { AuthFailure, GatewayRuntimeBindings } from '@floway-dev/gateway-runtime';
import { createLocalWebSearchService, type LocalWebSearchService } from '@floway-dev/gateway-web-search';
import type { Fetcher } from '@floway-dev/http';
import type { ExternalResourceFetcher, FileStore, ImageProcessor } from '@floway-dev/platform';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import {
  deriveUpstreamResponsesPrefixHashKey,
  type HttpCapture,
  type UpstreamHttpService,
  type UpstreamResponsesSessionStore,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Per-auth Poly130 prefix-hash key cache so a parent request and its
// `subRequestServices()` share one precomputed key table while releasing
// secret-derived state when the request finishes.
const responsesPrefixHashKeyCache = new WeakMap<GatewayAuth, PolyHashKey>();

export const responsesPrefixHashKeyFor = (auth: GatewayAuth): PolyHashKey => {
  let key = responsesPrefixHashKeyCache.get(auth);
  if (key === undefined) {
    key = deriveUpstreamResponsesPrefixHashKey(serverSecretBytes(auth.apiKey.serverSecret));
    responsesPrefixHashKeyCache.set(auth, key);
  }
  return key;
};

export interface GatewayResponsesSessionService extends UpstreamResponsesSessionStore {
  deleteByResponseId(upstreamId: string, responseId: string): Promise<number>;
  registerDeferredSnapshotExpander(
    previousResponseId: string,
    expand: () => Promise<readonly StoredOpenAIResponsesItem[] | null>,
  ): void;
  expandDeferredSnapshot(
    previousResponseId: string,
  ): Promise<readonly StoredOpenAIResponsesItem[] | null>;
}

const createScopedResponsesSessionStore = (
  backend: UpstreamResponsesStateBackend,
  apiKeyId: string,
  getPrefixHashKey: () => PolyHashKey,
): GatewayResponsesSessionService => {
  let deferredExpander: {
    readonly previousResponseId: string;
    readonly expand: () => Promise<readonly StoredOpenAIResponsesItem[] | null>;
    promise: Promise<readonly StoredOpenAIResponsesItem[] | null> | null;
  } | null = null;

  return {
    get prefixHashKey() {
      return getPrefixHashKey();
    },
    lookupLongestPrefix: (upstreamId, candidateHashesDesc, nowMs) =>
      backend.lookupLongestPrefix(upstreamId, apiKeyId, candidateHashesDesc, nowMs),
    upsert: record =>
      backend.upsert({ ...record, apiKeyId }),
    deleteAncestors: (upstreamId, prefixHash) =>
      backend.deleteAncestors(upstreamId, apiKeyId, prefixHash),
    deleteByResponseId: (upstreamId, responseId) =>
      backend.deleteByResponseId(upstreamId, apiKeyId, responseId),
    registerDeferredSnapshotExpander: (previousResponseId, expand) => {
      deferredExpander = { previousResponseId, expand, promise: null };
    },
    expandDeferredSnapshot: async previousResponseId => {
      if (deferredExpander?.previousResponseId !== previousResponseId) {
        throw new Error(
          `Invariant broken: deferred OpenAI Responses snapshot expander missing for "${previousResponseId}"`,
        );
      }
      deferredExpander.promise ??= deferredExpander.expand();
      return await deferredExpander.promise;
    },
  };
};

export interface GatewayAuth {
  readonly user: User;
  readonly apiKey: ApiKey;
  readonly upstreamIds: readonly string[] | null;
  readonly clientSettings: ResolvedClientSettings;
}

export interface GatewayServices extends UpstreamServices {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly responsesSession: GatewayResponsesSessionService;
  readonly gatewayRepo: Repo;
  readonly fileStore: FileStore;
  readonly imageProcessor: ImageProcessor;
  readonly dump: DumpAccumulator | null;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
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
  readonly externalResourceFetcher?: ExternalResourceFetcher;
  readonly localWebSearch?: LocalWebSearchService;
}): GatewayServices => {
  const { auth, startedAt, runtimeLocation, bindings, dump } = options;
  const runtimeRepo = createUpstreamRuntimeRepo(bindings.repo);
  const capture = options.httpCapture ?? dump?.httpCapture;

  const fetcherFactory = createOnDemandFetcherFactory({
    repo: bindings.repo,
    runtimeLocation,
    ...(options.sharedProxyCatalog !== undefined ? { sharedProxyCatalog: options.sharedProxyCatalog } : {}),
  });

  const externalResourceFetcher = options.externalResourceFetcher ?? bindings.externalResourceFetcher;
  const localWebSearch = options.localWebSearch ?? createLocalWebSearchService({ repo: bindings.repo });

  const fetcher = (upstream: UpstreamSnapshot): Fetcher => fetcherFactory.fetcher(upstream);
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
      sharedProxyCatalog: fetcherFactory.sharedProxyCatalog,
      externalResourceFetcher,
      localWebSearch,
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
      () => responsesPrefixHashKeyFor(auth),
    ),
    gatewayRepo: bindings.repo,
    fileStore: bindings.fileStore,
    imageProcessor: bindings.imageProcessor,
    dump,
    externalResourceFetcher,
    localWebSearch,
    subRequestServices,
  };
};
