import { fetchIndexedPageAndRecordUsage, fetchPageAndRecordUsage } from '../fetch-page.ts';
import type { SearchError } from '../ir/error.ts';
import type { SearchOperation, SearchRequestIR } from '../ir/request.ts';
import type { SearchOutcome, SearchPage, SearchResultIR } from '../ir/result.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from '../search.ts';
import {
  resolveFetchPageMaxBytes,
  type ConfiguredWebSearchBackend,
  type WebSearchBackendFailure,
  type WebSearchBackendRequest,
  type WebSearchFetchPageResult,
} from '../types.ts';
import { resolveDomains } from './filters.ts';
import { findInPage } from './find.ts';
import { matchPages } from './pages.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export interface SearchSession {
  execute<Op extends SearchOperation>(request: SearchRequestIR<Op>, signal: AbortSignal): Promise<SearchResultIR<Op>>;
}

interface SessionOptions {
  readonly apiKeyId: string;
  readonly repo: Repo;
  readonly getBackend: () => Promise<ConfiguredWebSearchBackend>;
}

type Query = Extract<SearchOperation, { kind: 'search' | 'image-search' }>;

type PageOutcome =
  | { readonly status: 'ok'; readonly page: SearchPage }
  | { readonly status: 'failed'; readonly scope: 'operation' | 'batch' | 'configuration'; readonly error: SearchError }
  | { readonly status: 'skipped' };

const withoutDestination = <T extends { readonly destinationHost?: string | null }>(item: T): Omit<T, 'destinationHost'> => {
  if (!('destinationHost' in item)) return item;
  const { destinationHost: _, ...rest } = item;
  return rest;
};

const unavailable = (configured: Exclude<ConfiguredWebSearchBackend, { type: 'enabled' }>) => ({
  status: 'failed',
  scope: 'configuration',
  error: {
    code: 'unavailable',
    message: configured.type === 'disabled'
      ? 'Web search backend is not configured on this gateway.'
      : `Web search backend ${configured.backend} is missing its credential on this gateway.`,
  },
} as const);

const runQuery = async (
  op: Query,
  request: SearchRequestIR,
  options: SessionOptions,
  signal: AbortSignal,
): Promise<SearchOutcome<Query>> => {
  const filters = request.filters ?? {};
  const { allowedDomains, blockedDomains, allows, restricted } = resolveDomains(filters, op.kind === 'search' ? op.domains : undefined);
  // Backends interpret [] as unrestricted. A disjoint intersection must never be sent.
  if (allowedDomains?.length === 0) {
    return { operationId: op.id, status: 'skipped' };
  }
  const active = await options.getBackend();
  if (signal.aborted) throw signal.reason;
  if (active.type !== 'enabled') return { operationId: op.id, ...unavailable(active) };
  // An explicit empty allow-list selects no search results. Keep configuration
  // errors visible and check explicit open/find URLs independently.
  if (filters.allowedDomains?.length === 0) return { operationId: op.id, status: 'skipped' };
  const query: WebSearchBackendRequest = {
    ...filters,
    query: op.query,
    ...(allowedDomains === undefined ? {} : { allowedDomains }),
    ...(blockedDomains === undefined ? {} : { blockedDomains }),
    ...(op.kind === 'search' && op.recencyDays !== undefined ? { recencyDays: op.recencyDays } : {}),
    ...(request.limits?.maxResults === undefined ? {} : { maxResults: request.limits.maxResults }),
    signal,
  };
  const args = { backend: active.impl, backendName: active.backend, keyId: options.apiKeyId, repo: options.repo, request: query };
  const failed = (error: WebSearchBackendFailure) => ({
    operationId: op.id, status: 'failed', scope: 'operation', error,
  } as const);
  // Providers implement different subsets of the filters. Check hits before
  // protocol rendering, history capture or thumbnail retrieval.
  if (op.kind === 'search') {
    const result = await runWebSearchAndRecordUsage(args);
    if (result.type === 'error') return failed(result.error);
    const hits = (restricted ? result.results.filter(hit => allows(hit.url, hit.destinationHost)) : result.results)
      .map(withoutDestination);
    return { operationId: op.id, status: 'ok', value: { kind: 'search', hits } };
  }
  const result = await runWebImageSearchAndRecordUsage(args);
  if (result.type === 'error') return failed(result.error);
  const images = (restricted
    ? result.images.filter(image => allows(image.imageUrl, image.destinationHost)
      && (image.sourceUrl === undefined || allows(image.sourceUrl)))
    : result.images).map(withoutDestination);
  return { operationId: op.id, status: 'ok', value: { kind: 'image-search', images } };
};

// A session belongs to one tool loop. Configuration resolution can be shared
// by the service, but pages, caller identity and cancellation never are.
export const createSearchSession = (options: SessionOptions): SearchSession => {
  const cache = new Map<string, SearchPage>();

  const loadPages = async (
    request: SearchRequestIR,
    requested: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<Map<string, PageOutcome>> => {
    const pages = new Map<string, PageOutcome>();
    const urls: string[] = [];
    const filters = request.filters ?? {};
    const { allows } = resolveDomains(filters);
    const maxBytes = resolveFetchPageMaxBytes(request.limits?.maxPageBytes);
    const indexOnly = Boolean(filters.indexOnly);
    const cacheKey = (url: string) => JSON.stringify([indexOnly, maxBytes, url]);
    const blocked = { status: 'skipped' } as const;
    // A redirect may leave the allowed domains. Cached pages are subject to
    // the current call's filters, including calls that only find text.
    const checkPage = (page: SearchPage): PageOutcome =>
      page.returnedUrl === page.requestedUrl || allows(page.returnedUrl)
        ? { status: 'ok', page } : blocked;
    for (const url of requested) {
      if (!allows(url)) {
        pages.set(url, blocked);
        continue;
      }
      const cached = cache.get(cacheKey(url));
      if (cached === undefined) urls.push(url);
      else pages.set(url, checkPage(cached));
    }
    if (urls.length === 0) return pages;

    const active = await options.getBackend();
    if (signal.aborted) throw signal.reason;
    if (active.type !== 'enabled') {
      const failure = unavailable(active);
      for (const url of urls) pages.set(url, failure);
      return pages;
    }

    let result: WebSearchFetchPageResult;
    const fetchRequest = { urls, maxBytes, signal };
    if (indexOnly) {
      const fetchIndexedPage = active.impl.fetchIndexedPage;
      if (fetchIndexedPage === undefined) {
        const error = {
          code: 'unavailable' as const,
          message: 'The configured search backend cannot retrieve pages without live access.',
        };
        for (const url of urls) pages.set(url, { status: 'failed', scope: 'batch', error });
        return pages;
      }
      result = await fetchIndexedPageAndRecordUsage({
        fetchIndexedPage,
        backendName: active.backend,
        keyId: options.apiKeyId,
        repo: options.repo,
        request: fetchRequest,
      });
    } else {
      result = await fetchPageAndRecordUsage({
        backend: active.impl,
        backendName: active.backend,
        keyId: options.apiKeyId,
        repo: options.repo,
        request: fetchRequest,
      });
    }
    if (signal.aborted) throw signal.reason;
    if (result.type === 'error') {
      for (const url of urls) pages.set(url, { status: 'failed', scope: 'batch', error: result.error });
      return pages;
    }
    const matched = matchPages(urls, result);
    for (const [url, entry] of matched) {
      const outcome = entry.status === 'ok' ? checkPage(entry.page) : entry;
      if (outcome.status === 'ok') cache.set(cacheKey(url), outcome.page);
      pages.set(url, outcome);
    }
    return pages;
  };

  function execute<Op extends SearchOperation>(request: SearchRequestIR<Op>, signal: AbortSignal): Promise<SearchResultIR<Op>>;
  async function execute(request: SearchRequestIR, signal: AbortSignal): Promise<SearchResultIR> {
    if (signal.aborted) throw signal.reason;
    const { operations } = request;
    if (operations.length === 0) return { outcomes: [] };
    const pageUrls = new Set<string>();
    for (const op of operations) {
      if (op.kind === 'open' || op.kind === 'find') pageUrls.add(op.url);
    }

    const pages = pageUrls.size === 0 ? undefined : await loadPages(request, pageUrls, signal);
    const outcomes = await Promise.all(operations.map(async (op): Promise<SearchOutcome> => {
      if (op.kind === 'search' || op.kind === 'image-search') {
        return await runQuery(op, request, options, signal);
      }
      const fetched = pages!.get(op.url)!;
      if (fetched.status !== 'ok') return { operationId: op.id, ...fetched };
      return {
        operationId: op.id,
        status: 'ok',
        value: op.kind === 'open'
          ? { kind: 'open', page: fetched.page }
          : { kind: 'find', matches: findInPage(fetched.page.content, op.pattern) },
      };
    }));
    if (signal.aborted) throw signal.reason;
    return { outcomes };
  }

  return { execute };
};
