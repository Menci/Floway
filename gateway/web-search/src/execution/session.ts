import { resolveFetchPageMaxBytes } from '../backends/shared.ts';
import { fetchPageAndRecordUsage } from '../fetch-page.ts';
import type { SearchError } from '../ir/error.ts';
import type { SearchOperation, SearchRequestIR } from '../ir/request.ts';
import type { SearchOutcome, SearchPage, SearchResultIR } from '../ir/result.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from '../search.ts';
import type { ConfiguredWebSearchBackend, WebSearchBackendRequest } from '../types.ts';
import { intersectAllowedDomains, isUrlAllowed } from './filters.ts';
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

const backendError = (error: { errorCode: SearchError['code']; message?: string }): SearchError => ({
  code: error.errorCode,
  ...(error.message === undefined ? {} : { message: error.message }),
});

const runQuery = async (
  op: Query,
  request: SearchRequestIR,
  active: ActiveBackend,
  options: SessionOptions,
  signal: AbortSignal,
): Promise<SearchOutcome<Query>> => {
  const filters = request.filters ?? {};
  const allowedDomains = intersectAllowedDomains(filters.allowedDomains, op.kind === 'search' ? op.domains : undefined);
  // Backends interpret [] as unrestricted. A disjoint intersection must never be sent.
  if (allowedDomains?.length === 0) {
    return { operationId: op.id, status: 'skipped', reason: 'empty-domain-intersection' };
  }
  const query: WebSearchBackendRequest = {
    ...filters,
    query: op.query,
    ...(allowedDomains === undefined ? {} : { allowedDomains }),
    ...(op.kind === 'search' && op.recencyDays !== undefined ? { recencyDays: op.recencyDays } : {}),
    ...(request.limits?.maxResults === undefined ? {} : { maxResults: request.limits.maxResults }),
    signal,
  };
  const args = { backend: active.impl, backendName: active.backend, keyId: options.apiKeyId, repo: options.repo, request: query };
  if (signal.aborted) throw signal.reason;
  const result = op.kind === 'search'
    ? await runWebSearchAndRecordUsage(args)
    : await runWebImageSearchAndRecordUsage(args);
  if (signal.aborted) throw signal.reason;
  if (result.type === 'error') {
    return { operationId: op.id, status: 'failed', scope: 'operation', error: backendError(result) };
  }
  return {
    operationId: op.id,
    status: 'ok',
    value: 'images' in result ? { kind: 'image-search', images: result.images } : { kind: 'search', hits: result.results },
  };
};

// A session belongs to one tool loop. Configuration resolution can be shared
// by the service, but pages, caller identity and cancellation never are.
export const createSearchSession = (options: SessionOptions): SearchSession => {
  const cache = new Map<string, SearchPage>();

  const loadPages = async (
    request: SearchRequestIR,
    getBackend: SessionOptions['getBackend'],
    signal: AbortSignal,
  ): Promise<Map<string, PageOutcome>> => {
    const pages = new Map<string, PageOutcome>();
    const pending = new Set<string>();
    const maxBytes = resolveFetchPageMaxBytes(request.limits?.maxPageBytes);
    const cacheKey = (url: string) => JSON.stringify([request.filters?.access, maxBytes, url]);
    for (const op of request.operations) {
      if (op.kind !== 'open' && op.kind !== 'find') continue;
      const url = op.url;
      if (pages.has(url) || pending.has(url)) continue;
      if (!isUrlAllowed(url, request.filters ?? {})) {
        pages.set(url, { status: 'skipped', reason: 'blocked-url' });
        continue;
      }
      const cached = cache.get(cacheKey(url));
      if (cached === undefined) pending.add(url);
      else pages.set(url, { status: 'ok', page: cached });
    }
    if (pending.size === 0) return pages;

    const active = await getBackend();
    if (signal.aborted) throw signal.reason;
    if (active.type !== 'enabled') {
      const failure = unavailable(active);
      for (const url of pending) pages.set(url, failure);
      return pages;
    }
    const urls = [...pending];
    const result = await fetchPageAndRecordUsage({
      backend: active.impl,
      backendName: active.backend,
      keyId: options.apiKeyId,
      repo: options.repo,
      request: { urls, maxBytes, signal },
    });
    if (signal.aborted) throw signal.reason;
    if (result.type === 'error') {
      const error = backendError(result);
      for (const url of urls) pages.set(url, { status: 'failed', scope: 'batch', error });
      return pages;
    }
    const matched = matchPages(urls, result, options.pageMatching ?? 'one-to-one');
    for (const [url, outcome] of matched) {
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
    for (const op of operations) {
      if (ids.has(op.id)) throw new TypeError(`Duplicate search operation ID: ${op.id}`);
      ids.add(op.id);
    }

    // A blocked or cached page needs no backend. Resolve once on first
    // dispatch so unrelated configuration errors cannot mask those outcomes.
    let backend: Promise<ConfiguredWebSearchBackend> | undefined;
    const getBackend = () => backend ??= options.getBackend();
    const pages = await loadPages(request, getBackend, signal);
    if (signal.aborted) throw signal.reason;
    const outcomes = await Promise.all(operations.map(async (op): Promise<SearchOutcome> => {
      if (op.kind === 'search' || op.kind === 'image-search') {
        const active = await getBackend();
        if (signal.aborted) throw signal.reason;
        if (active.type !== 'enabled') return { operationId: op.id, ...unavailable(active) };
        return await runQuery(op, request, active, options, signal);
      }
      const fetched = pages.get(op.url);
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
