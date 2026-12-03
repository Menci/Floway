import { AffinityCodec, createLegacyAffinityIdentityResolver } from './lib/affinity-codec.ts';
import { createExternalImageFetcher, type ExternalImageFetcher } from './lib/external-image-fetcher.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './lib/sidecar-codec.ts';
import type { ConfiguredWebSearchBackend } from './lib/web-search-types.ts';
import { createRunUpstreamFetcher } from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import { createUpstreamRuntimeRepo } from '../../../repo/index.ts';
import type {
  ApiKey,
  Repo,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
  User,
} from '../../../repo/types.ts';
import { resolveWebSearchBackendFromRepo } from '../search/common/lib/backend.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamKind,
  UpstreamPlugin,
  UpstreamServices,
} from '@floway-dev/upstream';

export type GatewayRepo = Repo;
export type RuntimeLocation = string;

// Narrowed immutable request authentication projection omitting raw API key
// secrets (`apiKey.key`, `apiKey.serverSecret`) and `user.passwordHash`.
export interface GatewayApiKeyAuth {
  readonly id: string;
  readonly userId: number;
  readonly name: string;
  readonly upstreamIds: readonly string[] | null;
  readonly randomizeUpstreams: boolean;
  readonly dumpRetentionSeconds: number | null;
  readonly openaiResponsesRetentionSeconds: number;
}

export interface GatewayUserAuth {
  readonly id: number;
  readonly username: string;
  readonly isAdmin: boolean;
}

export interface GatewayRequestAuth {
  readonly apiKey: GatewayApiKeyAuth;
  readonly user: GatewayUserAuth;
}

export const toGatewayRequestAuth = (apiKey: ApiKey, user: User): GatewayRequestAuth => Object.freeze({
  apiKey: Object.freeze({
    id: apiKey.id,
    userId: apiKey.userId,
    name: apiKey.name,
    upstreamIds: apiKey.upstreamIds === null ? null : Object.freeze([...apiKey.upstreamIds]),
    randomizeUpstreams: apiKey.randomizeUpstreams,
    dumpRetentionSeconds: apiKey.dumpRetentionSeconds,
    openaiResponsesRetentionSeconds: apiKey.openaiResponsesRetentionSeconds,
  }),
  user: Object.freeze({
    id: user.id,
    username: user.username,
    isAdmin: user.isAdmin,
  }),
});

export type OpenAIResponsesSnapshotMode = 'append' | 'replace';
export type OpenAIResponsesStatePolicy = Pick<GatewayApiKeyAuth, 'id' | 'openaiResponsesRetentionSeconds'>;

export interface OpenAIResponsesStatefulStore {
  readonly apiKeyId: string;
  readonly writesState: boolean;
  loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem[],
  ): Promise<void>;
  getItemById(id: string): StoredOpenAIResponsesItem | undefined;
  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void>;
  persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void>;
  commitSnapshot(responseId: string, mode: OpenAIResponsesSnapshotMode, outputItemIds: readonly string[]): Promise<void>;
}

// Connection-local WebSocket session backing for OpenAI Responses turns.
// Lives exclusively on per-run `GatewayServices` rather than in pipeline facts.
export interface OpenAIResponsesWsSession {
  createStore(
    apiKey: OpenAIResponsesStatePolicy,
    requestStartedAt: number,
    store: boolean | undefined,
  ): OpenAIResponsesStatefulStore;
  evictSnapshot(apiKeyId: string, id: string): void;
  commitInterruptedSnapshot(responseId: string, outputItemIds: readonly string[]): Promise<void>;
}

export interface LocalWebSearchPageCacheEntry {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly fullContentBytes: number;
}

export type LocalWebSearchBackendResolver = (
  repo: Pick<GatewayRepo, 'webSearchConfig'>,
) => Promise<ConfiguredWebSearchBackend>;

export interface LocalWebSearchService {
  readonly pageCache: Map<string, LocalWebSearchPageCacheEntry>;
  readonly resolveBackend: LocalWebSearchBackendResolver;
}

export const createLocalWebSearchService = (
  resolveBackend: LocalWebSearchBackendResolver = resolveWebSearchBackendFromRepo,
): LocalWebSearchService => ({
  pageCache: new Map(),
  resolveBackend,
});

export interface GatewayServices extends UpstreamServices {
  readonly auth: GatewayRequestAuth;
  readonly wsSession?: OpenAIResponsesWsSession;
  readonly localWebSearch: LocalWebSearchService;
  readonly unwrappedFetcher: UpstreamServices['fetcher'];
  readonly gatewayRepo: GatewayRepo;
  readonly runtimeLocation: RuntimeLocation;
  readonly affinityCodec: AffinityCodec;
  readonly sidecarCodec: SidecarCodecFactory;
  readonly externalImageFetcher: ExternalImageFetcher;
  readonly dump?: DumpAccumulator;
  readonly plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
}

export interface CreateGatewayServicesOptions {
  readonly auth: GatewayRequestAuth;
  readonly repo: GatewayRepo;
  readonly runtimeLocation: RuntimeLocation;
  readonly plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly serverSecret: string;
  readonly dump?: DumpAccumulator | null;
  readonly wsSession?: OpenAIResponsesWsSession;
  readonly imageProcessor?: ImageProcessor;
  readonly sidecarCodec?: SidecarCodecFactory;
  readonly localWebSearch?: LocalWebSearchService;
  readonly externalImageFetcher?: ExternalImageFetcher;
  readonly fetcher?: UpstreamServices['fetcher'];
  readonly unwrappedFetcher?: UpstreamServices['fetcher'];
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
    auth: options.auth,
    ...(options.wsSession !== undefined ? { wsSession: options.wsSession } : {}),
    localWebSearch: options.localWebSearch ?? createLocalWebSearchService(),
    fetcher: options.fetcher ?? runFetchers.fetcher,
    unwrappedFetcher: options.unwrappedFetcher ?? runFetchers.unwrappedFetcher,
    repo: createUpstreamRuntimeRepo(options.repo),
    gatewayRepo: options.repo,
    runtimeLocation: options.runtimeLocation,
    ...(options.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
    ...(dump !== undefined ? { dump } : {}),
    affinityCodec: new AffinityCodec(options.serverSecret, createLegacyAffinityIdentityResolver(options.repo)),
    sidecarCodec: options.sidecarCodec ?? createSidecarCodecFactory(options.serverSecret),
    externalImageFetcher: options.externalImageFetcher ?? createExternalImageFetcher(),
    plugins: options.plugins,
  };
};

// Sub-requests launched through `scope.run` omit the parent request's mutable
// dump collector and use the unwrapped fetcher while reusing immutable/stateless
// parent services and caches (auth, proxy catalog, affinity, sidecar, external
// image, and local web-search service).
export const createSubRequestServices = (parent: GatewayServices): GatewayServices => {
  const { dump: _omittedDump, wsSession: _omittedWsSession, ...shared } = parent;
  return {
    ...shared,
    fetcher: parent.unwrappedFetcher,
  };
};
