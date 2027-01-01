import { fetchPageAndRecordUsage } from '../fetch-page.ts';
import type { PageOperation, QueryOperation, SearchFilters, SearchOperation, SearchRequestIR } from '../ir/request.ts';
import type { SearchFailure, SearchMatch, SearchOutcome, SearchPage, SearchResultIR } from '../ir/result.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from '../search.ts';
import type {
  ConfiguredWebSearchBackend,
  WebSearchBackendFailure,
  WebSearchBackendRequest,
} from '../types.ts';
import { createDomainResolver } from './filters.ts';
import { matchPages } from './pages.ts';
import type { Repo } from '@floway-dev/gateway-repo';

// Default per-page UTF-8 byte cap for page fetches when `maxPageBytes` is omitted.
// Applied uniformly across backends to keep model-visible page output bounded.
const DEFAULT_FETCH_PAGE_MAX_BYTES = 10_240;
const MAX_FIND_MATCHES = 10;
const FIND_CONTEXT_CHARS = 200;

const resolveFetchPageMaxBytes = (maxBytes: number | undefined): number => {
  if (maxBytes === undefined) return DEFAULT_FETCH_PAGE_MAX_BYTES;
  const floored = Math.floor(maxBytes);
  if (!Number.isFinite(maxBytes) || floored <= 0) {
    throw new RangeError(`maxBytes must be a positive finite number: ${String(maxBytes)}.`);
  }
  return floored;
};

const findInPage = (text: string, pattern: string): SearchMatch[] => {
  if (pattern.length === 0) return [];
  const lowerText = text.toLowerCase();
  const lowerPat = pattern.toLowerCase();
  const matches: SearchMatch[] = [];
  let from = 0;
  while (matches.length < MAX_FIND_MATCHES) {
    const idx = lowerText.indexOf(lowerPat, from);
    if (idx < 0) break;
    const beforeStart = Math.max(0, idx - FIND_CONTEXT_CHARS);
    const afterEnd = Math.min(text.length, idx + lowerPat.length + FIND_CONTEXT_CHARS);
    matches.push({
      before: text.slice(beforeStart, idx),
      matched: text.slice(idx, idx + lowerPat.length),
      after: text.slice(idx + lowerPat.length, afterEnd),
    });
    from = idx + lowerPat.length;
  }
  return matches;
};

export interface SearchSession {
  execute<Op extends SearchOperation>(request: SearchRequestIR<Op>, signal: AbortSignal): Promise<SearchResultIR<Op>>;
}

interface SessionOptions {
  readonly apiKeyId: string;
  readonly repo: Repo;
  readonly getBackend: () => Promise<ConfiguredWebSearchBackend>;
}

type PageOutcome =
  | { readonly status: 'ok'; readonly page: SearchPage }
  | SearchFailure<PageOperation>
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
  op: QueryOperation,
  filters: SearchFilters,
  maxResults: number | undefined,
  resolveDomains: ReturnType<typeof createDomainResolver>,
  options: SessionOptions,
  signal: AbortSignal,
): Promise<SearchOutcome<QueryOperation>> => {
  const { allowedDomains, blockedDomains, allows, restricted } = resolveDomains(op.domains);
  // Backends interpret [] as unrestricted, whereas an empty allow-list denies all domains.
  if (allowedDomains?.length === 0 || (op.kind === 'image-search' && maxResults === 0)) {
    return { operationId: op.id, status: 'skipped' };
  }
  const active = await options.getBackend();
  if (signal.aborted) throw signal.reason;
  if (active.type !== 'enabled') return { operationId: op.id, ...unavailable(active) };
  if (filters.indexOnly && active.impl.supportsIndexOnly === false) {
    return {
      operationId: op.id, status: 'failed', scope: 'operation',
      error: { code: 'unavailable', message: 'The configured search backend cannot guarantee index-only search.' },
    };
  }
  const { allowedDomains: _rawAllowed, blockedDomains: _rawBlocked, ...baseFilters } = filters;
  const query: WebSearchBackendRequest = {
    ...baseFilters,
    query: op.query,
    ...(allowedDomains === undefined ? {} : { allowedDomains }),
    ...(blockedDomains === undefined ? {} : { blockedDomains }),
    ...(op.recencyDays !== undefined ? { recencyDays: op.recencyDays } : {}),
    ...(maxResults === undefined ? {} : { maxResults }),
    signal,
  };
  const args = { backend: active.impl, backendName: active.backend, keyId: options.apiKeyId, repo: options.repo, request: query };
  const failed = (error: WebSearchBackendFailure) => ({
    operationId: op.id, status: 'failed', scope: 'operation', error,
  } as const);
  // Providers implement different subsets of domain filters; enforce them here on all results.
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
  const cache = new Map<string, { page: SearchPage; finalUrlKnown: boolean }>();

  const loadPages = async (
    filters: SearchFilters,
    maxPageBytes: number | undefined,
    requested: ReadonlySet<string>,
    resolveDomains: ReturnType<typeof createDomainResolver>,
    signal: AbortSignal,
  ): Promise<Map<string, PageOutcome>> => {
    const { allows, restricted } = resolveDomains();
    const pages = new Map<string, PageOutcome>();
    const urls: string[] = [];
    const maxBytes = resolveFetchPageMaxBytes(maxPageBytes);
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
      if (cached === undefined || (restricted && !cached.finalUrlKnown)) urls.push(url);
      else pages.set(url, checkPage(cached.page));
    }
    if (urls.length === 0) return pages;

    const failPending = (failure: SearchFailure<PageOperation>) => {
      for (const url of urls) pages.set(url, failure);
      return pages;
    };
    const active = await options.getBackend();
    if (signal.aborted) throw signal.reason;
    if (active.type !== 'enabled') return failPending(unavailable(active));
    const finalUrlKnown = active.impl.reportsFinalUrl !== false;
    if (restricted && !finalUrlKnown) {
      return failPending({
        status: 'failed', scope: 'batch',
        error: { code: 'unavailable', message: 'The configured search backend cannot verify the final page URL.' },
      });
    }
    const fetchPage = indexOnly ? active.impl.fetchIndexedPage : active.impl.fetchPage;
    if (fetchPage === undefined) {
      return failPending({
        status: 'failed',
        scope: 'batch',
        error: { code: 'unavailable', message: 'The configured search backend cannot retrieve pages without live access.' },
      });
    }
    const result = await fetchPageAndRecordUsage({
      fetchPage: req => fetchPage.call(active.impl, req),
      backendName: active.backend,
      keyId: options.apiKeyId,
      repo: options.repo,
      request: { urls, maxBytes, signal },
    });
    if (signal.aborted) throw signal.reason;
    if (result.type === 'error') return failPending({ status: 'failed', scope: 'batch', error: result.error });
    const matched = matchPages(urls, result);
    for (const [url, entry] of matched) {
      const outcome = entry.status === 'ok' ? checkPage(entry.page) : entry;
      if (outcome.status === 'ok') cache.set(cacheKey(url), { page: outcome.page, finalUrlKnown });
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

    const filters = request.filters ?? {};
    const resolveDomains = createDomainResolver(filters);
    const pages = pageUrls.size === 0 ? undefined : await loadPages(filters, request.limits?.maxPageBytes, pageUrls, resolveDomains, signal);
    const outcomes = await Promise.all(operations.map(async (op): Promise<SearchOutcome> => {
      if (op.kind === 'search' || op.kind === 'image-search') {
        const limit = op.kind === 'image-search' ? request.limits?.maxImageResults : undefined;
        return await runQuery(op, filters, limit ?? request.limits?.maxResults, resolveDomains, options, signal);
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
