import { backendError, resolveFetchPageMaxBytes } from '../backends/shared.ts';
import { fetchPageAndRecordUsage } from '../fetch-page.ts';
import type { SearchOperation, SearchRequestIR } from '../ir/request.ts';
import type { SearchOutcome, SearchPage, SearchResultIR } from '../ir/result.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from '../search.ts';
import type { ConfiguredWebSearchBackend, WebSearchBackendFailure, WebSearchBackendRequest } from '../types.ts';
import { resolveDomains } from './filters.ts';
import { findInPage } from './find.ts';
import { matchPages, type PageOutcome } from './pages.ts';
import type { Repo } from '@floway-dev/gateway-repo';

export interface SearchSession {
  execute<Op extends SearchOperation>(request: SearchRequestIR<Op>, signal: AbortSignal): Promise<SearchResultIR<Op>>;
}

interface SessionOptions {
  readonly apiKeyId: string;
  readonly repo: Repo;
  readonly getBackend: () => Promise<ConfiguredWebSearchBackend>;
  readonly pageMatching?: 'one-to-one' | 'by-url';
}

type ActiveBackend = Extract<ConfiguredWebSearchBackend, { type: 'enabled' }>;
type Query = Extract<SearchOperation, { kind: 'search' | 'image-search' }>;

const unavailable = (configured: Exclude<ConfiguredWebSearchBackend, ActiveBackend>) => ({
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
  const { allowedDomains, blockedDomains, allows } = resolveDomains(filters, op.kind === 'search' ? op.domains : undefined);
  // Backends interpret [] as unrestricted. A disjoint intersection must never be sent.
  if (allowedDomains?.length === 0) {
    return { operationId: op.id, status: 'skipped', reason: 'empty-domain-intersection' };
  }
  const active = await options.getBackend();
  if (signal.aborted) throw signal.reason;
  if (active.type !== 'enabled') return { operationId: op.id, ...unavailable(active) };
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
  const failed = (failure: WebSearchBackendFailure) => ({
    operationId: op.id, status: 'failed', scope: 'operation', error: backendError(failure),
  } as const);
  // Providers implement different subsets of the filters. Check hits before
  // protocol rendering, history capture or thumbnail retrieval.
  const restricted = allowedDomains !== undefined || blockedDomains !== undefined;
  if (op.kind === 'search') {
    const result = await runWebSearchAndRecordUsage(args);
    if (result.type === 'error') return failed(result);
    const hits = restricted ? result.results.filter(hit => allows(hit.url)) : result.results;
    return { operationId: op.id, status: 'ok', value: { kind: 'search', hits } };
  }
  const result = await runWebImageSearchAndRecordUsage(args);
  if (result.type === 'error') return failed(result);
  const images = restricted
    ? result.images.filter(image => allows(image.imageUrl) && (image.sourceUrl === undefined || allows(image.sourceUrl)))
    : result.images;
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
    const cacheKey = (url: string) => JSON.stringify([filters.access, maxBytes, url]);
    const blocked = { status: 'skipped', reason: 'blocked-url' } as const;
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
    const result = await fetchPageAndRecordUsage({
      backend: active.impl,
      backendName: active.backend,
      keyId: options.apiKeyId,
      repo: options.repo,
      request: { urls, maxBytes, signal, access: filters.access },
    });
    if (signal.aborted) throw signal.reason;
    if (result.type === 'error') {
      const error = backendError(result);
      for (const url of urls) pages.set(url, { status: 'failed', scope: 'batch', error });
      return pages;
    }
    const matched = matchPages(urls, result, options.pageMatching ?? 'one-to-one');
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
    const ids = new Set<number>();
    const pageUrls = new Set<string>();
    for (const op of operations) {
      if (ids.has(op.id)) throw new TypeError(`Duplicate search operation ID: ${op.id}`);
      ids.add(op.id);
      if (op.kind === 'open' || op.kind === 'find') pageUrls.add(op.url);
    }

    const pages = pageUrls.size === 0 ? undefined : await loadPages(request, pageUrls, signal);
    if (signal.aborted) throw signal.reason;
    const outcomes = await Promise.all(operations.map(async (op): Promise<SearchOutcome> => {
      if (op.kind === 'search' || op.kind === 'image-search') {
        return await runQuery(op, request, options, signal);
      }
      const fetched = pages?.get(op.url);
      if (fetched === undefined) throw new Error(`Missing page outcome for operation ${op.id}`);
      if (fetched.status !== 'ok') return { operationId: op.id, ...fetched };
      return {
        operationId: op.id,
        status: 'ok',
        value: op.kind === 'open'
          ? { kind: 'open', page: fetched.page }
          : { kind: 'find', result: findInPage(fetched.page, op.pattern) },
      };
    }));
    if (signal.aborted) throw signal.reason;
    return { outcomes };
  }

  return { execute };
};
