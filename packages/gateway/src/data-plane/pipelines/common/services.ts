import {
  createOnDemandFetcherFactory,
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
} from '../chat/common/lib/affinity.ts';
import {
  createSidecarCodecFactory,
  type SidecarCodecFactory,
} from '../chat/common/lib/sidecar-codec.ts';
import type { Fetcher } from '@floway-dev/http';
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
  UpstreamHttpService,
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
  readonly http: UpstreamHttpService;
  readonly repo: UpstreamRuntimeRepo;
  readonly gatewayRepo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly dump: DumpAccumulator | null;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly sidecarCodecFactory: SidecarCodecFactory;
  readonly affinityCodec: AffinityCodec;
  readonly subRequestServices: (overrides?: SubRequestServicesOverrides) => GatewayServices;
}

export interface CreateGatewayServicesOptions {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly bindings: PipelineRuntimeBindings;
  readonly dump: DumpAccumulator | null;
  readonly sharedProxyCatalog?: SharedProxyCatalog;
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

export const createGatewayServices = (options: CreateGatewayServicesOptions): GatewayServices => {
  const { auth, startedAt, runtimeLocation, bindings, dump } = options;
  const runtimeRepo = createUpstreamRuntimeRepo(bindings.repo);

  const fetcherFactory = createOnDemandFetcherFactory({
    repo: bindings.repo,
    runtimeLocation,
    ...(options.sharedProxyCatalog !== undefined ? { sharedProxyCatalog: options.sharedProxyCatalog } : {}),
  });

  const externalResourceFetcher = options.externalResourceFetcher ?? getExternalResourceFetcher();
  const localWebSearch = options.localWebSearch ?? createLocalWebSearchService({ repo: bindings.repo });
  const sidecarCodecFactory = options.sidecarCodecFactory ?? createSidecarCodecFactory(auth.apiKey.serverSecret);
  const affinityCodec = options.affinityCodec ?? new AffinityCodec(
    auth.apiKey.serverSecret,
    createLegacyAffinityIdentityResolver(bindings.repo),
  );

  const fetcher = (upstream: UpstreamSnapshot): Fetcher => fetcherFactory.fetcher(upstream);
  const http: UpstreamHttpService = dump === null
    ? { fetcher }
    : { fetcher, capture: dump.httpCapture };

  const subRequestServices = (overrides?: SubRequestServicesOverrides): GatewayServices =>
    createGatewayServices({
      auth,
      startedAt: overrides?.startedAt ?? Date.now(),
      runtimeLocation,
      bindings,
      // Sub-requests omit the parent dump collector while reusing shared
      // stateless/catalog services.
      dump: null,
      sharedProxyCatalog: fetcherFactory.sharedProxyCatalog,
      externalResourceFetcher,
      localWebSearch,
      sidecarCodecFactory,
      affinityCodec,
    });

  return {
    auth,
    startedAt,
    runtimeLocation,
    http,
    repo: runtimeRepo,
    gatewayRepo: bindings.repo,
    imageProcessor: bindings.imageProcessor,
    dump,
    externalResourceFetcher,
    localWebSearch,
    sidecarCodecFactory,
    affinityCodec,
    subRequestServices,
  };
};
