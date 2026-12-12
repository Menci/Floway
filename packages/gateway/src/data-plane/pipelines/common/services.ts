import {
  createOnDemandFetcherFactory,
  type SharedProxyCatalog,
} from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import type { AuthFailure } from '../../../middleware/auth.ts';
import { createUpstreamRuntimeRepo } from '../../../repo/index.ts';
import type { ApiKey, Repo, UpstreamResponsesStateBackend, User } from '../../../repo/types.ts';
import type { GatewayRuntimeBindings } from '../../../runtime/bindings.ts';
import { createLocalWebSearchService, type LocalWebSearchService } from '../../tools/web-search/service.ts';
import type { Fetcher } from '@floway-dev/http';
import type { ExternalResourceFetcher } from '@floway-dev/platform';
import type {
  HttpCapture,
  UpstreamHttpService,
  UpstreamResponsesSessionStore,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const createScopedResponsesSessionStore = (
  backend: UpstreamResponsesStateBackend,
  apiKeyId: string,
): UpstreamResponsesSessionStore => ({
  lookupLongestPrefix: (upstreamId, candidateHashesDesc, nowMs) =>
    backend.lookupLongestPrefix(upstreamId, apiKeyId, candidateHashesDesc, nowMs),
  upsert: (record, expectedUpstreamVersion) =>
    backend.upsert({ ...record, apiKeyId }, expectedUpstreamVersion),
  deleteAncestors: (upstreamId, prefixHash) =>
    backend.deleteAncestors(upstreamId, apiKeyId, prefixHash),
});

export interface GatewayAuth {
  readonly user: User;
  readonly apiKey: ApiKey;
  readonly upstreamIds: readonly string[] | null;
  readonly randomizeUpstreams: boolean;
}

export interface GatewayServices extends UpstreamServices {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly gatewayRepo: Repo;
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
    responsesSession: createScopedResponsesSessionStore(bindings.repo.upstreamResponsesState, auth.apiKey.id),
    gatewayRepo: bindings.repo,
    imageProcessor: bindings.imageProcessor,
    dump,
    externalResourceFetcher,
    localWebSearch,
    subRequestServices,
  };
};
