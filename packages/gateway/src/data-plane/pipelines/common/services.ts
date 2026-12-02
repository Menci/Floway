import { AffinityCodec, createLegacyAffinityIdentityResolver } from './lib/affinity-codec.ts';
import { createExternalImageFetcher, type ExternalImageFetcher } from './lib/external-image-fetcher.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './lib/sidecar-codec.ts';
import { createRunUpstreamFetcher } from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import { createUpstreamRuntimeRepo } from '../../../repo/index.ts';
import type { Repo } from '../../../repo/types.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  Fetcher,
  UpstreamFetcherOptions,
  UpstreamKind,
  UpstreamPlugin,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface LocalWebSearchPageCacheEntry {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly fullContentBytes: number;
}

export interface LocalWebSearchService {
  readonly pageCache: Map<string, LocalWebSearchPageCacheEntry>;
}

export const createLocalWebSearchService = (): LocalWebSearchService => ({
  pageCache: new Map(),
});

export interface GatewayServices extends UpstreamServices {
  readonly unwrappedFetcher: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
  readonly gatewayRepo: Repo;
  readonly runtimeLocation: string;
  readonly dump?: DumpAccumulator;
  readonly affinityCodec: AffinityCodec;
  readonly sidecarCodec: SidecarCodecFactory;
  readonly externalImageFetcher: ExternalImageFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
}

export interface CreateGatewayServicesOptions {
  readonly repo: Repo;
  readonly runtimeLocation: string;
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly serverSecret: string;
  readonly dump?: DumpAccumulator | null;
  readonly imageProcessor?: ImageProcessor;
  readonly affinityCodec?: AffinityCodec;
  readonly sidecarCodec?: SidecarCodecFactory;
  readonly externalImageFetcher?: ExternalImageFetcher;
  readonly localWebSearch?: LocalWebSearchService;
  readonly fetcher?: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
  readonly unwrappedFetcher?: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
}

export const createGatewayServices = (options: CreateGatewayServicesOptions): GatewayServices => {
  const dump = options.dump ?? undefined;
  const runFetchers = options.fetcher !== undefined && options.unwrappedFetcher !== undefined
    ? { fetcher: options.fetcher, unwrappedFetcher: options.unwrappedFetcher }
    : createRunUpstreamFetcher({
        repo: options.repo,
        runtimeLocation: options.runtimeLocation,
        ...(dump !== undefined ? { capture: dump.http } : {}),
      });

  return {
    fetcher: options.fetcher ?? runFetchers.fetcher,
    unwrappedFetcher: options.unwrappedFetcher ?? runFetchers.unwrappedFetcher,
    repo: createUpstreamRuntimeRepo(options.repo),
    gatewayRepo: options.repo,
    runtimeLocation: options.runtimeLocation,
    ...(options.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
    ...(dump !== undefined ? { dump } : {}),
    affinityCodec: options.affinityCodec
      ?? new AffinityCodec(options.serverSecret, createLegacyAffinityIdentityResolver(options.repo)),
    sidecarCodec: options.sidecarCodec ?? createSidecarCodecFactory(options.serverSecret),
    externalImageFetcher: options.externalImageFetcher ?? createExternalImageFetcher(),
    localWebSearch: options.localWebSearch ?? createLocalWebSearchService(),
    plugins: options.plugins,
  };
};

// Sub-requests launched through `scope.run` omit the parent request's mutable
// dump collector and use the unwrapped fetcher while reusing immutable/stateless
// parent services and caches (proxy catalog, affinity, sidecar, external image,
// and local web-search page cache).
export const createSubRequestServices = (parent: GatewayServices): GatewayServices => {
  const { dump: _omittedDump, ...shared } = parent;
  return {
    ...shared,
    fetcher: parent.unwrappedFetcher,
  };
};
