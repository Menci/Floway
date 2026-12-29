import { extractUrlHostname, normalizeDomainEntry, normalizeDomainList } from '../domain-normalize.ts';
import type { SearchBackendErrorCode } from '../ir/error.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  resolveFetchPageMaxBytes,
  type WebSearchBackend,
  type WebSearchBackendHit,
  type WebSearchBackendImage,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
  type WebSearchImageBackendResult,
} from '../types.ts';
import {
  extractWebSearchBackendErrorMessage,
  fetchWithRetry,
  httpFailure,
  httpStatusToErrorCode,
  resolveWebSearchDateFilter,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/json-shared';

// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const MICROSOFT_WEB_IQ_SEARCH_URL = 'https://api.microsoft.ai/v3/search/web';
// https://learn.microsoft.com/en-us/web-iq/reference/image-search
const MICROSOFT_WEB_IQ_IMAGE_SEARCH_URL = 'https://api.microsoft.ai/v3/search/images';
const MICROSOFT_WEB_IQ_IMAGE_MAX_RESULTS = 30;
// `/v3/browse` accepts one URL per request (`maxLength` up to 500_000), so `fetchPage` fans out per URL.
// https://learn.microsoft.com/en-us/web-iq/reference/browse
const MICROSOFT_WEB_IQ_BROWSE_URL = 'https://api.microsoft.ai/v3/browse';
const MICROSOFT_WEB_IQ_BROWSE_DEFAULT_MAX_LENGTH = 50_000;
const MICROSOFT_WEB_IQ_BROWSE_MAX_LENGTH = 500_000;

const toMicrosoftQuery = (request: WebSearchBackendRequest, query: string) => {
  const allowedSites = normalizeDomainList(request.allowedDomains).map(domain => `site:${domain}`);
  const blockedSites = normalizeDomainList(request.blockedDomains).map(domain => `-site:${domain}`);
  return [query, ...allowedSites, ...blockedSites].join(' ');
};

const toMicrosoftRegion = (userLocation: WebSearchBackendRequest['userLocation']): string | undefined => {
  const candidate = userLocation?.country?.trim();
  return candidate && /^[a-z]{2}$/i.test(candidate) ? candidate.toUpperCase() : undefined;
};

const toMicrosoftLanguage = (language: string | undefined): string | undefined => {
  if (language === undefined) return undefined;
  const primary = language.trim().split(/[-_]/)[0].toLowerCase();
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
};

// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const toMicrosoftLocation = (userLocation: WebSearchBackendRequest['userLocation']): string | undefined => {
  const coords = userLocation?.coordinates;
  if (coords === undefined) return undefined;
  const { latitude, longitude } = coords;
  if (!(latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180)) {
    return undefined;
  }
  return `lat:${latitude};long:${longitude}`;
};

const formatIsoUtcWholeSeconds = (ms: number): string =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Web IQ `freshness` accepts relative values ("day"|"week"|"month"|"year") or
// an ISO 8601 UTC whole-second interval with `..` for an open boundary.
// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const toMicrosoftFreshness = (request: WebSearchBackendRequest): string | undefined => {
  const dateFilter = resolveWebSearchDateFilter(request);
  if (dateFilter === undefined) return undefined;
  if (dateFilter.kind === 'relative') return dateFilter.range;
  const start = dateFilter.afterMs !== undefined ? formatIsoUtcWholeSeconds(dateFilter.afterMs) : '..';
  const end = dateFilter.beforeMs !== undefined ? formatIsoUtcWholeSeconds(dateFilter.beforeMs) : '..';
  return `${start}/${end}`;
};

// With URL redirection enabled, Web IQ can replace the source URL with clickUrl.
// https://learn.microsoft.com/en-us/web-iq/reference/web-search#webresult
// https://learn.microsoft.com/en-us/web-iq/reference/image-search#imageresult
const redirectDestination = (value: Record<string, unknown>, url: string) =>
  url !== '' && typeof value.clickUrl === 'string' && value.clickUrl.trim() === url
    ? { destinationHost: typeof value.domain === 'string' ? normalizeDomainEntry(value.domain) : null }
    : {};

const normalizeImageResult = (value: unknown): WebSearchBackendImage | null => {
  if (!isJsonObject(value) || typeof value.url !== 'string' || value.url.trim().length === 0) {
    return null;
  }
  const imageUrl = value.url.trim();
  const sourceUrl = typeof value.hostPageUrl === 'string' && value.hostPageUrl.trim().length > 0
    ? value.hostPageUrl.trim()
    : undefined;
  const title = typeof value.title === 'string' && value.title.trim().length > 0 ? value.title.trim() : undefined;
  const description = typeof value.caption === 'string' && value.caption.trim().length > 0
    ? value.caption.trim()
    : undefined;
  const domain = typeof value.domain === 'string' && value.domain.trim().length > 0
    ? value.domain.trim()
    : extractUrlHostname(sourceUrl ?? imageUrl);
  return {
    imageUrl,
    ...redirectDestination(value, imageUrl),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(description !== undefined ? { description } : {}),
  };
};

const normalizeResult = (value: unknown): WebSearchBackendHit | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }

  const pageAge = (typeof value.lastUpdatedAt === 'string' && value.lastUpdatedAt.trim() ? value.lastUpdatedAt : undefined)
    ?? (typeof value.crawledAt === 'string' && value.crawledAt.trim() ? value.crawledAt : undefined);
  return {
    url: value.url,
    ...redirectDestination(value, value.url.trim()),
    title: value.title,
    ...(pageAge !== undefined ? { pageAge } : {}),
    content: toWebSearchTextBlocks(value.content),
  };
};

// One /v3/browse outcome. The fetchPage batch aggregates these and
// collapses to a {type:'error'} envelope only when every URL hard-failed.
type BrowseOutcome =
  | { kind: 'ok'; url: string; data: { url: string; title?: string; content?: string } }
  | { kind: 'cold'; url: string }
  | { kind: 'fail'; url: string; httpStatus?: number; message: string };

const postMicrosoftJson = (
  httpFetch: typeof fetch,
  apiKey: string,
  url: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> =>
  fetchWithRetry(() => httpFetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-apikey': apiKey,
    },
    body: JSON.stringify(body),
    ...(signal !== undefined ? { signal } : {}),
  }), signal);

const browseOneUrl = async (
  httpFetch: typeof fetch,
  apiKey: string,
  url: string,
  maxLength: number,
  liveCrawl: 'none' | 'fallback',
  signal?: AbortSignal,
): Promise<BrowseOutcome> => {
  try {
    const response = await postMicrosoftJson(httpFetch, apiKey, MICROSOFT_WEB_IQ_BROWSE_URL, {
      url,
      maxLength,
      // https://learn.microsoft.com/en-us/web-iq/reference/browse
      liveCrawl,
      contentFormat: 'markdown',
      ...(liveCrawl === 'fallback' ? { renderDynamicPages: true } : {}),
    }, signal);

    // Microsoft Web IQ returns 202 with `retryAfter` when the page isn't
    // cached and a live crawl was kicked off. Don't poll — Workers
    // can't afford the budget and re-issuing from the next model turn
    // is fine.
    if (response.status === 202) {
      return { kind: 'cold', url };
    }

    if (!response.ok) {
      const message = (await extractWebSearchBackendErrorMessage(response)) ?? `HTTP ${response.status}`;
      return { kind: 'fail', url, httpStatus: response.status, message };
    }

    const payload = await response.json();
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
      },
    };
  } catch (error) {
    return { kind: 'fail', url, message: error instanceof Error ? error.message : String(error) };
  }
};

export const createMicrosoftWebIqWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    const region = toMicrosoftRegion(request.userLocation);
    const language = toMicrosoftLanguage(request.language);
    const body: Record<string, unknown> = {
      query: toMicrosoftQuery(request, validatedQuery.query),
      count: limit,
      contentFormat: 'passage',
    };
    if (region) body.region = region;
    if (language) body.language = language;
    const location = toMicrosoftLocation(request.userLocation);
    if (location) body.location = location;
    const freshness = toMicrosoftFreshness(request);
    if (freshness) body.freshness = freshness;

    try {
      const response = await postMicrosoftJson(httpFetch, apiKey, MICROSOFT_WEB_IQ_SEARCH_URL, body, request.signal);

      if (response.ok) {
        const payload = await response.json();
        // Unexpected payload shape is a backend contract violation;
        // returning empty results would mask a real Microsoft Web IQ outage.
        if (!isJsonObject(payload) || !Array.isArray(payload.webResults)) {
          return {
            type: 'error',
            error: {
              code: 'unavailable',
              message: 'Microsoft Web IQ returned an unexpected payload shape; check provider status.',
            },
          };
        }
        const results = payload.webResults.map(normalizeResult).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        return { type: 'ok', results: results.slice(0, limit) };
      }

      const message = await extractWebSearchBackendErrorMessage(response);
      const fallback = response.status === 429 ? 'Microsoft Web IQ rate limited the request.'
        : response.status === 400 ? 'Microsoft Web IQ rejected the search query.'
          : response.status === 413 ? 'Microsoft Web IQ rejected the request as too large.'
            : 'Microsoft Web IQ search failed.';
      return { type: 'error', error: httpFailure(response.status, message ?? fallback) };
    } catch (error) {
      return {
        type: 'error',
        error: {
          code: 'unavailable',
          message: error instanceof Error ? error.message : 'Microsoft Web IQ search failed.',
        },
      };
    }
  };

  const searchImages = async (request: WebSearchBackendRequest): Promise<WebSearchImageBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    const region = toMicrosoftRegion(request.userLocation);
    const language = toMicrosoftLanguage(request.language);
    const body: Record<string, unknown> = {
      query: validatedQuery.query,
      maxResults: Math.min(limit, MICROSOFT_WEB_IQ_IMAGE_MAX_RESULTS),
    };
    if (region) body.region = region;
    if (language) body.language = language;

    try {
      const response = await postMicrosoftJson(httpFetch, apiKey, MICROSOFT_WEB_IQ_IMAGE_SEARCH_URL, body, request.signal);

      if (response.ok) {
        const payload = await response.json();
        if (!isJsonObject(payload) || !Array.isArray(payload.imageResults)) {
          return {
            type: 'error',
            error: {
              code: 'unavailable',
              message: 'Microsoft Web IQ image search returned an unexpected payload shape; check provider status.',
            },
          };
        }
        const images = payload.imageResults
          .map(normalizeImageResult)
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
          .slice(0, limit);
        return { type: 'ok', images };
      }

      const message = await extractWebSearchBackendErrorMessage(response);
      return {
        type: 'error',
        error: httpFailure(response.status, message ?? `Microsoft Web IQ image search failed (HTTP ${response.status}).`),
      };
    } catch (error) {
      return {
        type: 'error',
        error: {
          code: 'unavailable',
          message: error instanceof Error ? error.message : 'Microsoft Web IQ image search failed.',
        },
      };
    }
  };

  const fetchPage = async (request: WebSearchFetchPageRequest, liveCrawl: 'none' | 'fallback'): Promise<WebSearchFetchPageResult> => {
    if (request.urls.length === 0) {
      return { type: 'ok', pages: [], failures: [] };
    }

    const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
    const browseMaxLength = Math.min(
      MICROSOFT_WEB_IQ_BROWSE_MAX_LENGTH,
      Math.max(MICROSOFT_WEB_IQ_BROWSE_DEFAULT_MAX_LENGTH, maxBytes),
    );
    const outcomes = await Promise.all(
      request.urls.map(url => browseOneUrl(httpFetch, apiKey, url, browseMaxLength, liveCrawl, request.signal)),
    );

    // Whole-batch failure (every URL transport-failed or 5xx) collapses
    // into one {type:'error'} envelope; 4xx/202 stay per-URL so one bad
    // URL doesn't poison the batch.
    const allHardFail = outcomes.every(outcome => outcome.kind === 'fail' && (outcome.httpStatus === undefined || outcome.httpStatus >= 500));
    if (allHardFail) {
      const first = outcomes[0] as Extract<BrowseOutcome, { kind: 'fail' }>;
      return {
        type: 'error',
        error: first.httpStatus === undefined
          ? { code: 'unavailable', message: first.message }
          : httpFailure(first.httpStatus, first.message),
      };
    }

    const pages: Extract<WebSearchFetchPageResult, { type: 'ok' }>['pages'] = [];
    const failures: Extract<WebSearchFetchPageResult, { type: 'ok' }>['failures'] = [];

    for (const outcome of outcomes) {
      if (outcome.kind === 'ok') {
        const truncated = truncateUtf8(outcome.data.content ?? '', maxBytes);
        pages.push({
          url: outcome.data.url,
          requestedUrl: outcome.url,
          ...(outcome.data.title !== undefined ? { title: outcome.data.title } : {}),
          content: truncated.content,
          truncated: truncated.truncated,
          fullContentBytes: truncated.fullContentBytes,
        });
        continue;
      }

      if (outcome.kind === 'cold') {
        failures.push({ url: outcome.url, error: { code: 'unavailable', message: 'live crawl pending' } });
        continue;
      }

      // 430 is the Browse-only "Too Many On-Demand Crawls" signal.
      const code: SearchBackendErrorCode = outcome.httpStatus === 430
        ? 'too_many_requests'
        : outcome.httpStatus === undefined
          ? 'unavailable'
          : httpStatusToErrorCode(outcome.httpStatus);
      failures.push({ url: outcome.url, error: { code, message: outcome.message } });
    }

    return { type: 'ok', pages, failures };
  };

  return {
    search,
    searchImages,
    fetchPage: request => fetchPage(request, 'fallback'),
    fetchIndexedPage: request => fetchPage(request, 'none'),
  };
};
