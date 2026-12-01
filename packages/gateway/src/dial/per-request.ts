import { createFetcher, type CreateFetcherInput } from './fetcher.ts';
import { createLazyProxyCatalog, loadProxyCatalog } from './proxy-catalog.ts';
import type { HttpCapture } from '../dump/http-capture.ts';
import { getRepo } from '../repo/index.ts';
import { entryMatchesColo, isDirectFallbackId, normalizeProxyFallbackList } from '../repo/proxy-fallback-list.ts';
import type { Repo } from '../repo/types.ts';
import { getFetch, getHttpContentDecoders, getSocketDial } from '@floway-dev/platform';
import { runDirectConnectRequest, runProxiedRequest } from '@floway-dev/proxy';
import type { Fetcher, ProxyFallbackEntry, UpstreamFetcherOptions, UpstreamRecord, UpstreamSnapshot } from '@floway-dev/upstream';

export class InvalidProxyConfigurationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'InvalidProxyConfigurationError';
  }
}

export interface RunUpstreamFetcherOptions {
  readonly repo: Pick<Repo, 'proxies' | 'proxyBackoffs'>;
  readonly runtimeLocation: string | null;
  readonly capture?: HttpCapture;
  readonly runProxied?: CreateFetcherInput['runProxied'];
  readonly runDirectFetch?: Fetcher;
  readonly runDirectConnect?: CreateFetcherInput['runDirectConnect'];
  readonly socketDial?: CreateFetcherInput['socketDial'];
  readonly contentDecoders?: CreateFetcherInput['contentDecoders'];
}

export interface RunUpstreamFetcher {
  readonly fetcher: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
  readonly unwrappedFetcher: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
}

// Per-run lazy upstream fetcher resolver shared across data-plane calls,
// auxiliary token exchanges/probes, and isolated sub-requests. Proxy catalog
// records are loaded on demand and cached alongside raw per-upstream fetchers
// keyed by upstream id, while HttpCapture wrapping applies only to data-plane
// calls so auxiliary and sub-request traffic never pollutes capture.exchanges.
export const createRunUpstreamFetcher = (options: RunUpstreamFetcherOptions): RunUpstreamFetcher => {
  const catalog = createLazyProxyCatalog(options.repo);
  const rawByUpstreamId = new Map<string, Promise<Fetcher>>();
  const capturedByUpstreamId = new Map<string, Promise<Fetcher>>();

  const buildRawFetcher = async (upstream: UpstreamSnapshot): Promise<Fetcher> => {
    const matched = upstream.proxyFallbackList.filter(entry => entryMatchesColo(entry, options.runtimeLocation));
    const referencedProxyIds = new Set<string>();
    for (const entry of matched) {
      if (!isDirectFallbackId(entry.id)) referencedProxyIds.add(entry.id);
    }
    const { proxyById, parseErrors } = await catalog.resolve(referencedProxyIds);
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
      fallbackList: upstream.proxyFallbackList,
      runtimeLocation: options.runtimeLocation,
      proxyById,
      runProxied: options.runProxied ?? runProxiedRequest,
      runDirectFetch: options.runDirectFetch ?? getFetch(),
      runDirectConnect: options.runDirectConnect ?? runDirectConnectRequest,
      socketDial: options.socketDial ?? getSocketDial,
      contentDecoders: options.contentDecoders ?? getHttpContentDecoders,
    });
  };

  const unwrappedFetcher = (upstream: UpstreamSnapshot): Promise<Fetcher> => {
    let cached = rawByUpstreamId.get(upstream.id);
    if (cached === undefined) {
      cached = buildRawFetcher(upstream);
      rawByUpstreamId.set(upstream.id, cached);
    }
    return cached;
  };

  const fetcher = (upstream: UpstreamSnapshot, fetchOptions?: UpstreamFetcherOptions): Promise<Fetcher> => {
    if (fetchOptions?.purpose === 'auxiliary' || options.capture === undefined) {
      return unwrappedFetcher(upstream);
    }
    let cached = capturedByUpstreamId.get(upstream.id);
    if (cached === undefined) {
      const capture = options.capture;
      cached = unwrappedFetcher(upstream).then(raw => capture.wrapFetcher(raw, upstream.id));
      capturedByUpstreamId.set(upstream.id, cached);
    }
    return cached;
  };

  return { fetcher, unwrappedFetcher };
};

// Parse failures on individual proxy rows are isolated to the upstreams that
// actually request their fetcher: a single malformed URL does not take down
// every other upstream in the same request.
const createFetcherResolver = async (
  runtimeLocation: string | null,
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'proxyFallbackList'>[],
  validation: 'lazy' | 'eager',
): Promise<(upstreamId: string) => Fetcher> => {
  const repo = getRepo();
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
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'lazy');

export const createValidatedPerRequestFetcher = (
  runtimeLocation: string | null,
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'proxyFallbackList'>[],
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'eager');

// A fallback policy that no saved upstream owns, such as an edit form's
// in-progress list. Every referenced proxy must resolve before any dial, and
// the fetcher keeps no backoff state because there is no persisted
// (proxy, upstream) pair to attach it to.
export const createDetachedFetcher = async (
  rawList: readonly ProxyFallbackEntry[],
  runtimeLocation: string | null,
): Promise<Fetcher> => {
  const list = normalizeProxyFallbackList(rawList);
  const referenced = new Set(list.filter(entry => !isDirectFallbackId(entry.id)).map(entry => entry.id));
  const repo = getRepo();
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
