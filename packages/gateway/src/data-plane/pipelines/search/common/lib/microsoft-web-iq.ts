import { normalizeDomainList } from './domain-normalize.ts';
import {
  extractWebSearchBackendErrorMessage,
  fetchWithRetry,
  httpStatusToErrorCode,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '../../../../../shared/json-helpers.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  MAX_FETCH_PAGE_BYTES,
  type WebSearchBackend,
  type WebSearchBackendErrorCode,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';

// https://webiq.microsoft.ai/documentation/quick-start/
const MICROSOFT_WEB_IQ_SEARCH_URL = 'https://api.microsoft.ai/v3/search/web';
const MICROSOFT_WEB_IQ_BROWSE_URL = 'https://api.microsoft.ai/v3/browse';

const toMicrosoftQuery = (request: WebSearchBackendRequest, query: string): string => {
  const allowedSites = normalizeDomainList(request.allowedDomains).map(domain => `site:${domain}`);
  const blockedSites = normalizeDomainList(request.blockedDomains).map(domain => `-site:${domain}`);
  return [query, ...allowedSites, ...blockedSites].join(' ');
};

const toMicrosoftRegion = (userLocation: WebSearchBackendRequest['userLocation']): string | undefined => {
  const candidate = userLocation?.country?.trim();
  return candidate && /^[a-z]{2}$/i.test(candidate) ? candidate.toUpperCase() : undefined;
};

const normalizeResult = (
  value: unknown,
): Extract<WebSearchBackendResult, { readonly type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }

  const pageAge = typeof value.lastUpdatedAt === 'string' && value.lastUpdatedAt.trim().length > 0
    ? value.lastUpdatedAt
    : typeof value.crawledAt === 'string' && value.crawledAt.trim().length > 0
      ? value.crawledAt
      : undefined;

  return {
    source: value.url,
    title: value.title,
    ...(pageAge === undefined ? {} : { pageAge }),
    content: toWebSearchTextBlocks(value.content),
  };
};

type BrowseOutcome =
  | {
    readonly kind: 'ok';
    readonly url: string;
    readonly data: {
      readonly url: string;
      readonly title?: string;
      readonly content?: string;
      readonly lastUpdatedAt?: string;
      readonly crawledAt?: string;
    };
  }
  | { readonly kind: 'cold'; readonly url: string }
  | { readonly kind: 'fail'; readonly url: string; readonly httpStatus: number; readonly message: string };

const browseOneUrl = async (
  httpFetch: typeof fetch,
  apiKey: string,
  url: string,
  signal?: AbortSignal,
): Promise<BrowseOutcome> => {
  try {
    const response = await fetchWithRetry(() => httpFetch(MICROSOFT_WEB_IQ_BROWSE_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-apikey': apiKey,
      },
      body: JSON.stringify({
        url,
        maxLength: 50_000,
        liveCrawl: 'fallback',
        contentFormat: 'markdown',
        renderDynamicPages: true,
      }),
      ...(signal !== undefined ? { signal } : {}),
    }), signal);

    if (response.status === 202) {
      return { kind: 'cold', url };
    }

    if (!response.ok) {
      const message = (await extractWebSearchBackendErrorMessage(response)) ?? `HTTP ${response.status}`;
      return { kind: 'fail', url, httpStatus: response.status, message };
    }

    const payload: unknown = await response.json();
    if (!isJsonObject(payload) || typeof payload.url !== 'string') {
      return { kind: 'fail', url, httpStatus: response.status, message: 'Microsoft Web IQ browse returned an unexpected payload.' };
    }
    return {
      kind: 'ok',
      url,
      data: {
        url: payload.url,
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
        ...(typeof payload.content === 'string' ? { content: payload.content } : {}),
        ...(typeof payload.lastUpdatedAt === 'string' ? { lastUpdatedAt: payload.lastUpdatedAt } : {}),
        ...(typeof payload.crawledAt === 'string' ? { crawledAt: payload.crawledAt } : {}),
      },
    };
  } catch (error) {
    return { kind: 'fail', url, httpStatus: 0, message: error instanceof Error ? error.message : String(error) };
  }
};

export const createMicrosoftWebIqWebSearchBackend = (
  apiKey: string,
  deps?: { readonly fetch?: typeof fetch },
): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    const body: Record<string, unknown> = {
      query: toMicrosoftQuery(request, validatedQuery.query),
      count: limit,
      contentFormat: 'passage',
    };
    const region = toMicrosoftRegion(request.userLocation);
    if (region) {
      body.region = region;
    }

    try {
      const response = await fetchWithRetry(() => httpFetch(MICROSOFT_WEB_IQ_SEARCH_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-apikey': apiKey,
        },
        body: JSON.stringify(body),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      }), request.signal);

      if (response.ok) {
        const payload: unknown = await response.json();
        if (!isJsonObject(payload) || !Array.isArray(payload.webResults)) {
          return {
            type: 'error',
            errorCode: 'unavailable',
            message: 'Microsoft Web IQ returned an unexpected payload shape; check provider status.',
          };
        }
        const results = payload.webResults
          .map(normalizeResult)
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        return {
          type: 'ok',
          results: results.slice(0, limit),
        };
      }

      const message = await extractWebSearchBackendErrorMessage(response);

      if (response.status === 429) {
        return {
          type: 'error',
          errorCode: httpStatusToErrorCode(response.status),
          message: message ?? 'Microsoft Web IQ rate limited the request.',
        };
      }
      if (response.status === 400) {
        return {
          type: 'error',
          errorCode: httpStatusToErrorCode(response.status),
          message: message ?? 'Microsoft Web IQ rejected the search query.',
        };
      }
      if (response.status === 413) {
        return {
          type: 'error',
          errorCode: httpStatusToErrorCode(response.status),
          message: message ?? 'Microsoft Web IQ rejected the request as too large.',
        };
      }

      return {
        type: 'error',
        errorCode: httpStatusToErrorCode(response.status),
        message: message ?? 'Microsoft Web IQ search failed.',
      };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Microsoft Web IQ search failed.',
      };
    }
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    if (request.urls.length === 0) {
      return { type: 'ok', pages: [], failures: [] };
    }

    const outcomes = await Promise.all(request.urls.map(url => browseOneUrl(httpFetch, apiKey, url, request.signal)));

    const allHardFail = outcomes.every(
      outcome => outcome.kind === 'fail' && (outcome.httpStatus === 0 || outcome.httpStatus >= 500),
    );
    if (allHardFail) {
      const first = outcomes[0] as Extract<BrowseOutcome, { readonly kind: 'fail' }>;
      return { type: 'error', errorCode: 'unavailable', message: first.message };
    }

    const pages: Array<Extract<WebSearchFetchPageResult, { readonly type: 'ok' }>['pages'][number]> = [];
    const failures: Array<Extract<WebSearchFetchPageResult, { readonly type: 'ok' }>['failures'][number]> = [];

    for (const outcome of outcomes) {
      if (outcome.kind === 'ok') {
        const truncated = truncateUtf8(outcome.data.content ?? '', MAX_FETCH_PAGE_BYTES);
        pages.push({
          url: outcome.data.url,
          ...(outcome.data.title !== undefined ? { title: outcome.data.title } : {}),
          content: truncated.content,
          truncated: truncated.truncated,
          fullContentBytes: truncated.fullContentBytes,
        });
        continue;
      }

      if (outcome.kind === 'cold') {
        failures.push({ url: outcome.url, errorCode: 'unavailable', message: 'live crawl pending' });
        continue;
      }

      // 430 is Microsoft Web IQ Browse's "Too Many On-Demand Crawls" status.
      const errorCode: WebSearchBackendErrorCode = outcome.httpStatus === 430
        ? 'too_many_requests'
        : httpStatusToErrorCode(outcome.httpStatus);
      failures.push({ url: outcome.url, errorCode, message: outcome.message });
    }

    return { type: 'ok', pages, failures };
  };

  return { search, fetchPage };
};
