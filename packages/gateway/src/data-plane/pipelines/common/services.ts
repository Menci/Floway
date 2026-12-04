import {
  createOnDemandFetcherFactory,
  type OnDemandFetcherFactoryOptions,
  type SharedProxyCatalog,
} from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import type { DumpBroker } from '../../../dump/broker.ts';
import { getDumpBroker, getDumpStore } from '../../../dump/registry.ts';
import type { DumpStore } from '../../../dump/store-contract.ts';
import { createUpstreamRuntimeRepo, getRepo } from '../../../repo/index.ts';
import type { ApiKey, Repo, User } from '../../../repo/types.ts';
import { createLocalWebSearchService, type LocalWebSearchService } from '../../tools/web-search/service.ts';
import {
  AffinityCodec,
  createLegacyAffinityIdentityResolver,
} from '../chat/common/affinity.ts';
import {
  createSidecarCodecFactory,
  type SidecarCodecFactory,
} from '../chat/common/sidecar-codec.ts';
import {
  getExternalResourceFetcher,
  getFileStore,
  getImageCacheStore,
  getImageProcessor,
  type ExternalResourceFetcher,
  type FileStore,
  type ImageCacheStore,
  type ImageProcessor,
} from '@floway-dev/platform';
import type {
  Fetcher,
  FetcherOptions,
  UpstreamRuntimeRepo,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface PipelineRuntimeBindings {
  readonly repo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly imageCacheStore: ImageCacheStore;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly fileStore: FileStore;
}

export interface GatewayAuth {
  readonly user: User;
  readonly apiKey: ApiKey;
  readonly upstreamIds: readonly string[] | null;
  readonly randomizeUpstreams: boolean;
}

export interface SubRequestServicesOverrides {
  readonly startedAt?: number;
}

export interface GatewayServices extends UpstreamServices {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly repo: UpstreamRuntimeRepo;
  readonly gatewayRepo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly imageCacheStore: ImageCacheStore;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly fileStore: FileStore;
  readonly dump: DumpAccumulator | null;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly sidecarCodecFactory: SidecarCodecFactory;
  readonly affinityCodec: AffinityCodec;
  readonly withInferenceDialHook: <T>(onDialStart: () => void, fn: () => Promise<T>) => Promise<T>;
  readonly subRequestServices: (overrides?: SubRequestServicesOverrides) => GatewayServices;
}

export interface CreateGatewayServicesOptions {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly bindings: PipelineRuntimeBindings;
  readonly dump: DumpAccumulator | null;
  readonly sharedProxyCatalog?: SharedProxyCatalog;
  readonly fetcherOverrides?: Partial<Omit<OnDemandFetcherFactoryOptions, 'repo' | 'runtimeLocation' | 'sharedProxyCatalog'>>;
  readonly externalResourceFetcher?: ExternalResourceFetcher;
  readonly localWebSearch?: LocalWebSearchService;
  readonly sidecarCodecFactory?: SidecarCodecFactory;
  readonly affinityCodec?: AffinityCodec;
}

export const resolveDefaultPipelineBindings = (): PipelineRuntimeBindings => ({
  repo: getRepo(),
  imageProcessor: getImageProcessor(),
  imageCacheStore: getImageCacheStore(),
  dumpStore: getDumpStore(),
  dumpBroker: getDumpBroker(),
  fileStore: getFileStore(),
});

const wrapWithDialHook = (
  fetcher: Fetcher,
  fireDialHooks: () => void,
): Fetcher => async (url, init) => {
  fireDialHooks();
  return await fetcher(url, init);
};

export const createGatewayServices = (options: CreateGatewayServicesOptions): GatewayServices => {
  const { auth, startedAt, runtimeLocation, bindings, dump } = options;
  const runtimeRepo = createUpstreamRuntimeRepo(bindings.repo);

  const fetcherFactory = createOnDemandFetcherFactory({
    repo: bindings.repo,
    runtimeLocation,
    ...(options.sharedProxyCatalog !== undefined ? { sharedProxyCatalog: options.sharedProxyCatalog } : {}),
    ...options.fetcherOverrides,
  });

  const externalResourceFetcher = options.externalResourceFetcher ?? getExternalResourceFetcher();
  const localWebSearch = options.localWebSearch ?? createLocalWebSearchService({ repo: bindings.repo });
  const sidecarCodecFactory = options.sidecarCodecFactory ?? createSidecarCodecFactory(auth.apiKey.serverSecret);
  const affinityCodec = options.affinityCodec ?? new AffinityCodec(
    auth.apiKey.serverSecret,
    createLegacyAffinityIdentityResolver(bindings.repo),
  );

  // Per-run inference dial hook stack. Only `fetcher(upstream, { capture: true })`
  // fires it so auxiliary token exchanges and probes never stamp TTFT or write
  // to `HttpCapture.exchanges`.
  const dialHookStack: Array<() => void> = [];
  const fireDialHook = (): void => {
    const active = dialHookStack.at(-1);
    active?.();
  };

  const capturedFetchersByUpstreamId = new Map<string, Fetcher>();

  const fetcher = (upstream: UpstreamSnapshot, fetchOptions?: FetcherOptions): Fetcher => {
    const base = fetcherFactory.fetcher(upstream);
    if (fetchOptions?.capture !== true) return base;

    let captured = capturedFetchersByUpstreamId.get(upstream.id);
    if (captured === undefined) {
      const maybeRecorded = dump === null ? base : dump.http.wrapFetcher(base, upstream.id);
      captured = wrapWithDialHook(maybeRecorded, fireDialHook);
      capturedFetchersByUpstreamId.set(upstream.id, captured);
    }
    return captured;
  };

  const withInferenceDialHook = async <T>(onDialStart: () => void, fn: () => Promise<T>): Promise<T> => {
    dialHookStack.push(onDialStart);
    try {
      return await fn();
    } finally {
      const idx = dialHookStack.lastIndexOf(onDialStart);
      if (idx >= 0) dialHookStack.splice(idx, 1);
    }
  };

  const subRequestServices = (overrides?: SubRequestServicesOverrides): GatewayServices =>
    createGatewayServices({
      auth,
      startedAt: overrides?.startedAt ?? Date.now(),
      runtimeLocation,
      bindings,
      // Sub-requests omit the parent dump collector and use unwrapped fetchers
      // while reusing shared stateless/catalog services.
      dump: null,
      sharedProxyCatalog: fetcherFactory.sharedProxyCatalog,
      ...(options.fetcherOverrides !== undefined ? { fetcherOverrides: options.fetcherOverrides } : {}),
      externalResourceFetcher,
      localWebSearch,
      sidecarCodecFactory,
      affinityCodec,
    });

  return {
    auth,
    startedAt,
    runtimeLocation,
    fetcher,
    repo: runtimeRepo,
    gatewayRepo: bindings.repo,
    imageProcessor: bindings.imageProcessor,
    imageCacheStore: bindings.imageCacheStore,
    dumpStore: bindings.dumpStore,
    dumpBroker: bindings.dumpBroker,
    fileStore: bindings.fileStore,
    dump,
    externalResourceFetcher,
    localWebSearch,
    sidecarCodecFactory,
    affinityCodec,
    withInferenceDialHook,
    subRequestServices,
  };
};
