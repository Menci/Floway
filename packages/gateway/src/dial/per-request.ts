import { createFetcher } from './fetcher.ts';
import { loadProxyCatalog } from './proxy-catalog.ts';
import { getRepo } from '../repo/index.ts';
import { entryMatchesColo, isDirectFallbackId, normalizeProxyFallbackList } from '../repo/proxy-fallback-list.ts';
import type { Repo } from '../repo/types.ts';
import { getFetch, getHttpContentDecoders, getSocketDial } from '@floway-dev/platform';
import { runDirectConnectRequest, runProxiedRequest } from '@floway-dev/proxy';
import type { Fetcher, ProxyFallbackEntry } from '@floway-dev/upstream';

export interface UpstreamEgressConfig {
  readonly id: string;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

export class InvalidProxyConfigurationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'InvalidProxyConfigurationError';
  }
}

// Parse failures on individual proxy rows are isolated to the upstreams that
// actually request their fetcher: a single malformed URL does not take down
// every other upstream in the same request.
const createFetcherResolver = async (
  runtimeLocation: string | null,
  upstreams: readonly UpstreamEgressConfig[],
  validation: 'lazy' | 'eager',
  repo: Repo = getRepo(),
): Promise<(upstreamId: string) => Fetcher> => {
  const configuredById = new Map<string, ProxyFallbackEntry[]>(
    upstreams.map(u => [u.id, [...u.proxyFallbackList]]),
  );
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
  upstreams: readonly UpstreamEgressConfig[],
  repo?: Repo,
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'lazy', repo);

export const createValidatedPerRequestFetcher = (
  runtimeLocation: string | null,
  upstreams: readonly UpstreamEgressConfig[],
  repo?: Repo,
): Promise<(upstreamId: string) => Fetcher> => createFetcherResolver(runtimeLocation, upstreams, 'eager', repo);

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
