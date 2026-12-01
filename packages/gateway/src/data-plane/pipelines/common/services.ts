import { AffinityCodec, createLegacyAffinityIdentityResolver } from './lib/affinity.ts';
import { createExternalImageFetcher, type ExternalImageFetcher } from './lib/external-image-fetcher.ts';
import { createLocalWebSearchService, type LocalWebSearchService } from './lib/local-web-search.ts';
import { createOpenAIResponsesHttpStore, type OpenAIResponsesStatefulStore } from './lib/responses-store.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './lib/sidecar-codec.ts';
import { createPerRequestFetcher } from '../../../dial/per-request.ts';
import type { DumpAccumulator } from '../../../dump/accumulator.ts';
import { getRepo } from '../../../repo/index.ts';
import type { ApiKey, Repo, User } from '../../../repo/types.ts';
import type { Fetcher, UpstreamServices, UpstreamSnapshot } from '@floway-dev/upstream';

export interface ApiKeyAuthContext {
  readonly apiKey: ApiKey;
  readonly subject: Pick<User, 'id' | 'isAdmin'>;
}

export type OpenAIResponsesStoreFactory = (
  startedAt: number,
  store: boolean | undefined,
) => OpenAIResponsesStatefulStore;

export interface GatewayServices extends UpstreamServices {
  readonly repo: Repo;
  readonly auth: ApiKeyAuthContext;
  readonly runtimeLocation: string;
  readonly dump?: DumpAccumulator | undefined;
  readonly affinity: Pick<AffinityCodec, 'wrap' | 'unwrap'>;
  readonly sidecarCodec: SidecarCodecFactory;
  readonly responsesStore: OpenAIResponsesStoreFactory;
  readonly localWebSearch: LocalWebSearchService;
  readonly externalImageFetcher: ExternalImageFetcher;
  createSubRequestServices(): GatewayServices;
}

export interface CreateGatewayServicesOptions {
  readonly repo?: Repo;
  readonly apiKey: ApiKey;
  readonly subject: Pick<User, 'id' | 'isAdmin'>;
  readonly runtimeLocation: string;
  readonly dump?: DumpAccumulator | undefined;
  readonly responsesStore?: OpenAIResponsesStoreFactory | undefined;
  readonly localWebSearch?: LocalWebSearchService | undefined;
  readonly externalImageFetcher?: ExternalImageFetcher | undefined;
  readonly fetcherFactory?: ((upstream: UpstreamSnapshot) => Promise<Fetcher>) | undefined;
}

export const createGatewayServices = (options: CreateGatewayServicesOptions): GatewayServices => {
  const repo = options.repo ?? getRepo();
  const { apiKey, subject, runtimeLocation, dump, fetcherFactory } = options;
  const localWebSearch = options.localWebSearch ?? createLocalWebSearchService(repo, apiKey.id);
  const createResponsesStore: OpenAIResponsesStoreFactory = options.responsesStore
    ?? ((startedAt, store) => createOpenAIResponsesHttpStore(repo, apiKey, startedAt, store));

  let cachedResponsesStore: { startedAt: number; persist: boolean; value: OpenAIResponsesStatefulStore } | undefined;
  const fetcherByUpstream = new Map<string, Promise<Fetcher>>();

  const fetcher = (upstream: UpstreamSnapshot): Promise<Fetcher> => {
    const existing = fetcherByUpstream.get(upstream.id);
    if (existing !== undefined) return existing;

    const pending = (fetcherFactory !== undefined
      ? fetcherFactory(upstream)
      : createPerRequestFetcher(runtimeLocation, [upstream], repo).then(resolve => resolve(upstream.id))
    ).then(resolved => (dump === undefined ? resolved : dump.http.wrapFetcher(resolved, upstream.id)));

    fetcherByUpstream.set(upstream.id, pending);
    void pending.catch(() => {
      if (fetcherByUpstream.get(upstream.id) === pending) {
        fetcherByUpstream.delete(upstream.id);
      }
    });
    return pending;
  };

  return {
    repo,
    auth: { apiKey, subject },
    runtimeLocation,
    dump,
    fetcher,
    affinity: new AffinityCodec(apiKey.serverSecret, createLegacyAffinityIdentityResolver(repo)),
    sidecarCodec: createSidecarCodecFactory(apiKey.serverSecret),
    localWebSearch,
    externalImageFetcher: options.externalImageFetcher ?? createExternalImageFetcher(),
    responsesStore(startedAt, store) {
      const persist = store !== false;
      if (cachedResponsesStore === undefined) {
        cachedResponsesStore = { startedAt, persist, value: createResponsesStore(startedAt, store) };
      } else if (cachedResponsesStore.startedAt !== startedAt || cachedResponsesStore.persist !== persist) {
        throw new Error('OpenAI Responses stages changed the client storage preferences within one run');
      }
      return cachedResponsesStore.value;
    },
    createSubRequestServices: () => createGatewayServices({
      repo,
      apiKey,
      subject,
      runtimeLocation,
      dump: undefined,
      localWebSearch,
      ...(fetcherFactory !== undefined ? { fetcherFactory } : {}),
    }),
  };
};
