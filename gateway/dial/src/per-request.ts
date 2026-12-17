import { entryMatchesColo } from './colo-match.ts';
import { createFetcher } from './fetcher.ts';
import { loadProxyCatalog, type ProxyCatalog, type ProxyEntry } from './proxy-catalog.ts';
import { createWebSocketDialer } from './websocket-dialer.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { ProxyRecord, Repo } from '@floway-dev/gateway-repo';
import type { Fetcher, WebSocketDialer } from '@floway-dev/http';
import { getFetch, getHttpContentDecoders, getRuntimeKind, getSocketDial } from '@floway-dev/platform';
import {
  parseProxyUri,
  runDirectConnectRequest,
  runDirectConnectWebSocket,
  runProxiedRequest,
  runProxiedWebSocket,
  type ProxyUriError,
} from '@floway-dev/proxy';
import { isDirectFallbackId, normalizeProxyFallbackList, type ProxyFallbackEntry } from '@floway-dev/upstream-shared';

interface UpstreamDialTarget {
  readonly id: string;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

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
const createSharedProxyCatalog = (repo: Pick<Repo, 'proxies'>): SharedProxyCatalog => {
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
}

interface OnDemandFetcherFactory {
  readonly fetcher: (upstream: UpstreamDialTarget) => Fetcher;
  readonly webSocketDialer: (upstream: UpstreamDialTarget) => WebSocketDialer;
  readonly sharedProxyCatalog: SharedProxyCatalog;
}

const directWebSocketFetchForRuntime = (): Fetcher | undefined =>
  getRuntimeKind() === 'cloudflare' ? getFetch() : undefined;

export const createOnDemandFetcherFactory = (
  options: OnDemandFetcherFactoryOptions,
): OnDemandFetcherFactory => {
  const sharedProxyCatalog = options.sharedProxyCatalog ?? createSharedProxyCatalog(options.repo);
  const cachedByUpstreamId = new Map<string, Fetcher>();
  const cachedWsByUpstreamId = new Map<string, WebSocketDialer>();

  const createLazyUpstreamClient = <T extends (...args: never[]) => Promise<unknown>>(
    cache: Map<string, T>,
    build: (upstream: UpstreamDialTarget, proxyById: ReadonlyMap<string, ProxyEntry>) => T,
    buildErrorClient: (message: string) => T,
    wrapLazy: (resolveInner: () => Promise<T>) => T,
  ) => (upstream: UpstreamDialTarget): T => {
    const existing = cache.get(upstream.id);
    if (existing !== undefined) return existing;

    const matched = upstream.proxyFallbackList.filter(entry => entryMatchesColo(entry, options.runtimeLocation));
    const referencedProxyIds = [...new Set(
      matched.filter(entry => !isDirectFallbackId(entry.id)).map(entry => entry.id),
    )];

    if (referencedProxyIds.length === 0) {
      const direct = build(upstream, EMPTY_PROXY_CATALOG.proxyById);
      cache.set(upstream.id, direct);
      return direct;
    }

    let resolvedPromise: Promise<T> | null = null;
    const resolveInner = (): Promise<T> => {
      if (resolvedPromise !== null) return resolvedPromise;
      resolvedPromise = sharedProxyCatalog.ensureProxies(referencedProxyIds).then(
        ({ proxyById, parseErrors }) => {
          const bad = matched.find(entry => parseErrors.has(entry.id));
          if (bad !== undefined) {
            const err = parseErrors.get(bad.id)!;
            return buildErrorClient(`upstream ${upstream.id} references malformed proxy ${bad.id}: ${err.message}`);
          }
          return build(upstream, proxyById);
        },
        error => {
          resolvedPromise = null;
          throw error;
        },
      );
      return resolvedPromise;
    };

    const lazy = wrapLazy(resolveInner);
    cache.set(upstream.id, lazy);
    return lazy;
  };

  const fetcher = createLazyUpstreamClient<Fetcher>(
    cachedByUpstreamId,
    (upstream, proxyById) => createFetcher({
      repo: options.repo,
      upstreamId: upstream.id,
      fallbackList: [...upstream.proxyFallbackList],
      runtimeLocation: options.runtimeLocation,
      proxyById,
      runProxied: runProxiedRequest,
      runDirectFetch: getFetch(),
      runDirectConnect: runDirectConnectRequest,
      socketDial: getSocketDial,
      contentDecoders: getHttpContentDecoders,
    }),
    message => async () => { throw new Error(message); },
    resolveInner => async (url, init) => await (await resolveInner())(url, init),
  );

  const webSocketDialer = createLazyUpstreamClient<WebSocketDialer>(
    cachedWsByUpstreamId,
    (upstream, proxyById) => {
      const directFetch = directWebSocketFetchForRuntime();
      return createWebSocketDialer({
        repo: options.repo,
        upstreamId: upstream.id,
        fallbackList: [...upstream.proxyFallbackList],
        runtimeLocation: options.runtimeLocation,
        proxyById,
        runProxied: runProxiedWebSocket,
        runDirectConnect: runDirectConnectWebSocket,
        ...(directFetch !== undefined ? { runDirectFetch: directFetch } : {}),
        socketDial: getSocketDial,
      });
    },
    message => async () => { throw new Error(message); },
    resolveInner => async (url, init) => await (await resolveInner())(url, init),
  );

  return { fetcher, webSocketDialer, sharedProxyCatalog };
};

// Parse failures on individual proxy rows are isolated to the upstreams that
// actually request their fetcher: a single malformed URL does not take down
// every other upstream in the same request.
const createFetcherResolver = async (
  runtimeLocation: string | null,
  upstreams: readonly UpstreamDialTarget[],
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
      fallbackList: [...configuredById.get(upstreamId)!],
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
  upstreams: readonly UpstreamDialTarget[],
  repo?: Repo,
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'lazy', repo);

export const createValidatedPerRequestFetcher = (
  runtimeLocation: string | null,
  upstreams: readonly UpstreamDialTarget[],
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
