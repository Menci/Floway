import { createFetcher } from './fetcher.ts';
import { loadProxyCatalog, type ProxyCatalog, type ProxyEntry } from './proxy-catalog.ts';
import { getRepo } from '../repo/index.ts';
import { entryMatchesColo, isDirectFallbackId, normalizeProxyFallbackList } from '../repo/proxy-fallback-list.ts';
import type { ProxyRecord, Repo } from '../repo/types.ts';
import type { Fetcher, HttpContentDecoders, HttpRequest } from '@floway-dev/http';
import { getFetch, getHttpContentDecoders, getSocketDial, type SocketDial } from '@floway-dev/platform';
import {
  parseProxyUri,
  runDirectConnectRequest,
  runProxiedRequest,
  type ProxyConfig,
  type ProxyRequestTarget,
  type ProxyUriError,
  type RunDirectConnectRequestOptions,
  type RunProxiedRequestOptions,
} from '@floway-dev/proxy';
import type { ProxyFallbackEntry, UpstreamRecord, UpstreamSnapshot } from '@floway-dev/upstream';

export class InvalidProxyConfigurationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'InvalidProxyConfigurationError';
  }
}

export interface SharedProxyCatalog {
  ensureProxies(ids: readonly string[]): Promise<ProxyCatalog>;
}

const EMPTY_PROXY_CATALOG: ProxyCatalog = {
  proxyById: new Map(),
  parseErrors: new Map(),
};

// Lazily loads proxy rows on the first non-direct lookup and caches parsed
// proxy configs / parse errors across the run and its sub-requests. Direct-only
// upstreams pay zero DB RTT.
export const createSharedProxyCatalog = (repo: Pick<Repo, 'proxies'>): SharedProxyCatalog => {
  let rawByIdPromise: Promise<Map<string, ProxyRecord>> | null = null;
  const proxyById = new Map<string, ProxyEntry>();
  const parseErrors = new Map<string, ProxyUriError>();

  const loadRawById = (): Promise<Map<string, ProxyRecord>> => {
    if (rawByIdPromise !== null) return rawByIdPromise;
    rawByIdPromise = repo.proxies.list().then(
      records => new Map(records.map(record => [record.id, record] as const)),
      error => {
        rawByIdPromise = null;
        throw error;
      },
    );
    return rawByIdPromise;
  };

  return {
    ensureProxies: async ids => {
      if (ids.length === 0) return EMPTY_PROXY_CATALOG;
      const missing = ids.filter(id => !proxyById.has(id) && !parseErrors.has(id));
      if (missing.length > 0) {
        const rawById = await loadRawById();
        for (const id of missing) {
          if (proxyById.has(id) || parseErrors.has(id)) continue;
          const record = rawById.get(id);
          if (record === undefined) continue;
          try {
            proxyById.set(id, {
              config: parseProxyUri(record.url),
              dialTimeoutMs: record.dialTimeoutSeconds === null ? null : record.dialTimeoutSeconds * 1000,
            });
          } catch (error) {
            parseErrors.set(id, error as ProxyUriError);
          }
        }
      }
      return { proxyById, parseErrors };
    },
  };
};

export interface OnDemandFetcherFactoryOptions {
  readonly repo: Pick<Repo, 'proxies' | 'proxyBackoffs'>;
  readonly runtimeLocation: string | null;
  readonly sharedProxyCatalog?: SharedProxyCatalog;
  readonly runProxied?: (
    config: ProxyConfig,
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: RunProxiedRequestOptions,
  ) => Promise<Response>;
  readonly runDirectFetch?: Fetcher;
  readonly runDirectConnect?: (
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: RunDirectConnectRequestOptions,
  ) => Promise<Response>;
  readonly socketDial?: () => SocketDial;
  readonly contentDecoders?: () => HttpContentDecoders;
}

export interface OnDemandFetcherFactory {
  readonly fetcher: (upstream: Pick<UpstreamSnapshot, 'id' | 'proxyFallbackList'>) => Fetcher;
  readonly sharedProxyCatalog: SharedProxyCatalog;
}

export const createOnDemandFetcherFactory = (
  options: OnDemandFetcherFactoryOptions,
): OnDemandFetcherFactory => {
  const sharedProxyCatalog = options.sharedProxyCatalog ?? createSharedProxyCatalog(options.repo);
  const cachedByUpstreamId = new Map<string, Fetcher>();
  const runProxied = options.runProxied ?? runProxiedRequest;
  const runDirectConnect = options.runDirectConnect ?? runDirectConnectRequest;
  const socketDial = options.socketDial ?? getSocketDial;
  const contentDecoders = options.contentDecoders ?? getHttpContentDecoders;
  const resolveDirectFetch = (): Fetcher => options.runDirectFetch ?? getFetch();

  const fetcher = (upstream: Pick<UpstreamSnapshot, 'id' | 'proxyFallbackList'>): Fetcher => {
    const existing = cachedByUpstreamId.get(upstream.id);
    if (existing !== undefined) return existing;

    const matched = upstream.proxyFallbackList.filter(entry => entryMatchesColo(entry, options.runtimeLocation));
    const referencedProxyIds = [...new Set(
      matched.filter(entry => !isDirectFallbackId(entry.id)).map(entry => entry.id),
    )];

    if (referencedProxyIds.length === 0) {
      const direct = createFetcher({
        repo: options.repo,
        upstreamId: upstream.id,
        fallbackList: [...upstream.proxyFallbackList],
        runtimeLocation: options.runtimeLocation,
        proxyById: EMPTY_PROXY_CATALOG.proxyById,
        runProxied,
        runDirectFetch: resolveDirectFetch(),
        runDirectConnect,
        socketDial,
        contentDecoders,
      });
      cachedByUpstreamId.set(upstream.id, direct);
      return direct;
    }

    let resolvedPromise: Promise<Fetcher> | null = null;
    const resolveInner = (): Promise<Fetcher> => {
      if (resolvedPromise !== null) return resolvedPromise;
      resolvedPromise = sharedProxyCatalog.ensureProxies(referencedProxyIds).then(
        ({ proxyById, parseErrors }) => {
          const bad = matched.find(entry => parseErrors.has(entry.id));
          if (bad !== undefined) {
            const err = parseErrors.get(bad.id)!;
            return async () => {
              throw new Error(`upstream ${upstream.id} references malformed proxy ${bad.id}: ${err.message}`);
            };
          }
          return createFetcher({
            repo: options.repo,
            upstreamId: upstream.id,
            fallbackList: [...upstream.proxyFallbackList],
            runtimeLocation: options.runtimeLocation,
            proxyById,
            runProxied,
            runDirectFetch: resolveDirectFetch(),
            runDirectConnect,
            socketDial,
            contentDecoders,
          });
        },
        error => {
          resolvedPromise = null;
          throw error;
        },
      );
      return resolvedPromise;
    };

    const lazyFetcher: Fetcher = async (url, init) => {
      const inner = await resolveInner();
      return await inner(url, init);
    };
    cachedByUpstreamId.set(upstream.id, lazyFetcher);
    return lazyFetcher;
  };

  return { fetcher, sharedProxyCatalog };
};

// Parse failures on individual proxy rows are isolated to the upstreams that
// actually request their fetcher: a single malformed URL does not take down
// every other upstream in the same request.
const createFetcherResolver = async (
  runtimeLocation: string | null,
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'proxyFallbackList'>[],
  validation: 'lazy' | 'eager',
  repo: Repo = getRepo(),
): Promise<(upstreamId: string) => Fetcher> => {
  const configuredById = new Map(upstreams.map(u => [u.id, u.proxyFallbackList] as const));
  const fallbackById = new Map(upstreams.map(u => [
    u.id,
    u.proxyFallbackList.filter(entry => entryMatchesColo(entry, runtimeLocation)),
  ] as const));

  const referencedProxyIds = new Set<string>();
  const catalogLists = validation === 'eager' ? configuredById.values() : fallbackById.values();
  for (const list of catalogLists) {
    for (const entry of list) {
      if (!isDirectFallbackId(entry.id)) referencedProxyIds.add(entry.id);
    }
  }

  const { proxyById, parseErrors: proxyParseErrors } = await loadProxyCatalog(repo, referencedProxyIds);

  return upstreamId => {
    // Fail loud on an unknown upstream id. Silently substituting `[]`
    // would route the request through direct-fetch only, masking a stale
    // api-key→upstream binding or a typo in the caller as a working
    // proxy-bypass.
    const list = fallbackById.get(upstreamId);
    if (list === undefined) {
      throw new Error(`unknown upstream id requested from per-request fetcher: ${upstreamId}`);
    }
    const validationList = validation === 'eager' ? configuredById.get(upstreamId)! : list;
    const bad = validationList.find(entry => proxyParseErrors.has(entry.id));
    if (bad !== undefined) {
      const first = bad.id;
      const err = proxyParseErrors.get(first)!;
      if (validation === 'eager') throw new InvalidProxyConfigurationError(`upstream ${upstreamId} references malformed proxy ${first}: ${err.message}`, err);
      return async () => { throw new Error(`upstream ${upstreamId} references malformed proxy ${first}: ${err.message}`); };
    }
    const unknown = validationList.find(entry => !isDirectFallbackId(entry.id) && !proxyById.has(entry.id));
    if (validation === 'eager' && unknown !== undefined) throw new InvalidProxyConfigurationError(`unknown proxy id in fallback list: ${unknown.id}`);
    return createFetcher({
      repo,
      upstreamId,
      fallbackList: configuredById.get(upstreamId)!,
      runtimeLocation,
      proxyById,
      runProxied: runProxiedRequest,
      runDirectFetch: getFetch(),
      runDirectConnect: runDirectConnectRequest,
      socketDial: getSocketDial,
      contentDecoders: getHttpContentDecoders,
    });
  };
};

export const createPerRequestFetcher = (
  runtimeLocation: string | null,
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'proxyFallbackList'>[],
  repo?: Repo,
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'lazy', repo);

export const createValidatedPerRequestFetcher = (
  runtimeLocation: string | null,
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'proxyFallbackList'>[],
  repo?: Repo,
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'eager', repo);

// A fallback policy that no saved upstream owns, such as an edit form's
// in-progress list. Every referenced proxy must resolve before any dial, and
// the fetcher keeps no backoff state because there is no persisted
// (proxy, upstream) pair to attach it to.
export const createDetachedFetcher = async (
  rawList: readonly ProxyFallbackEntry[],
  runtimeLocation: string | null,
  repo: Repo = getRepo(),
): Promise<Fetcher> => {
  const list = normalizeProxyFallbackList(rawList);
  const referenced = new Set(list.filter(entry => !isDirectFallbackId(entry.id)).map(entry => entry.id));
  const { proxyById, parseErrors } = await loadProxyCatalog(repo, referenced);

  for (const id of referenced) {
    const err = parseErrors.get(id);
    if (err !== undefined) throw new InvalidProxyConfigurationError(`malformed proxy ${id}: ${err.message}`, err);
    if (!proxyById.has(id)) throw new InvalidProxyConfigurationError(`unknown proxy id in fallback list: ${id}`);
  }

  return createFetcher({
    repo,
    upstreamId: null,
    fallbackList: list,
    runtimeLocation,
    proxyById,
    runProxied: runProxiedRequest,
    runDirectFetch: getFetch(),
    runDirectConnect: runDirectConnectRequest,
    socketDial: getSocketDial,
    contentDecoders: getHttpContentDecoders,
  });
};
