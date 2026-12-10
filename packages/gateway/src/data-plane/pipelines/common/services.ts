import {
  createOnDemandFetcherFactory,
  type SharedProxyCatalog,
} from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import { createUpstreamRuntimeRepo } from '../../../repo/index.ts';
import type { ApiKey, Repo, User } from '../../../repo/types.ts';
import type { GatewayRuntimeBindings } from '../../../runtime/bindings.ts';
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
  type ExternalResourceFetcher,
  type ImageProcessor,
} from '@floway-dev/platform';
import type {
  UpstreamHttpService,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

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
  readonly gatewayRepo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly dump: DumpAccumulator | null;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly localWebSearch: LocalWebSearchService;
  readonly sidecarCodecFactory: SidecarCodecFactory;
  readonly affinityCodec: AffinityCodec;
  readonly subRequestServices: (overrides?: SubRequestServicesOverrides) => GatewayServices;
}

export interface GatewayWebSocketServices {
  readonly bindings: GatewayRuntimeBindings;
  readonly runtimeLocation: string;
  readonly reauthenticate: () => Promise<GatewayAuth | null>;
  readonly createTurnDump: (
    auth: GatewayAuth,
    requestBytes: Uint8Array,
    startedAt: number,
  ) => DumpAccumulator | null;
  readonly createTurnServices: (options: {
    readonly auth: GatewayAuth;
    readonly startedAt: number;
    readonly dump: DumpAccumulator | null;
  }) => GatewayServices;
}

export interface CreateGatewayServicesOptions {
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly bindings: GatewayRuntimeBindings;
  readonly dump: DumpAccumulator | null;
  readonly sharedProxyCatalog?: SharedProxyCatalog;
  readonly externalResourceFetcher?: ExternalResourceFetcher;
  readonly localWebSearch?: LocalWebSearchService;
  readonly sidecarCodecFactory?: SidecarCodecFactory;
  readonly affinityCodec?: AffinityCodec;
}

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
