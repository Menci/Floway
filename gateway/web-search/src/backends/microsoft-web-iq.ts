import { normalizeDomainList } from '../domain-normalize.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
  type WebSearchBackend,
  type WebSearchBackendErrorCode,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchImageResult,
} from '../types.ts';
import {
  extractPrimaryIso639_1,
  extractUrlHostname,
  extractWebSearchBackendErrorMessage,
  fetchWithRetry,
  httpStatusToErrorCode,
  parseIsoDateMs,
  resolveFetchPageMaxBytes,
  toIsoUtcWholeSeconds,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/protocols/common';

// Microsoft publishes api.microsoft.ai/v3 as Web IQ's REST API base.
// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const MICROSOFT_WEB_IQ_SEARCH_URL = 'https://api.microsoft.ai/v3/search/web';
// https://learn.microsoft.com/en-us/web-iq/reference/image-search
const MICROSOFT_WEB_IQ_IMAGE_SEARCH_URL = 'https://api.microsoft.ai/v3/search/images';
const MICROSOFT_WEB_IQ_IMAGE_MAX_RESULTS = 30;
// Microsoft Web IQ's `browse` API is single-URL; we issue Promise.all over the batch.
// Per-iteration concurrency is naturally bounded by the shim's iteration cap
// (~30) and the model's parallel call count (≤4 in practice).
// https://webiq.microsoft.ai/documentation/quick-start/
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

// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const toMicrosoftLocation = (userLocation: WebSearchBackendRequest['userLocation']): string | undefined => {
  const coords = userLocation?.coordinates;
  if (coords === undefined) return undefined;
  const { latitude, longitude } = coords;
  if (
    !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
  ) {
    return undefined;
  }
  return `lat:${latitude};long:${longitude}`;
};

// Web IQ `freshness` accepts relative values ("day"|"week"|"month"|"year") or
// an ISO 8601 UTC whole-second interval with `..` for an open boundary.
// https://learn.microsoft.com/en-us/web-iq/reference/web-search
const toMicrosoftFreshness = (request: WebSearchBackendRequest): string | undefined => {
  const afterMs = parseIsoDateMs(request.publishedAfter);
  const beforeMs = parseIsoDateMs(request.publishedBefore);
  if (
    (afterMs !== undefined || beforeMs !== undefined)
    && (afterMs === undefined || beforeMs === undefined || afterMs <= beforeMs)
  ) {
    const start = toIsoUtcWholeSeconds(request.publishedAfter);
    const end = toIsoUtcWholeSeconds(request.publishedBefore);
    if (start !== undefined && end !== undefined) return `${start}/${end}`;
    if (start !== undefined) return `${start}/..`;
    if (end !== undefined) return `../${end}`;
  }
  if (request.recencyDays !== undefined) {
    return request.recencyDays <= 1
      ? 'day'
      : request.recencyDays <= 7
        ? 'week'
        : request.recencyDays <= 30
          ? 'month'
          : 'year';
  }
  return undefined;
};

const normalizeImageResult = (value: unknown): WebSearchImageResult | null => {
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
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(description !== undefined ? { description } : {}),
  };
};

const normalizeResult = (value: unknown): Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }

  const pageAge =
    typeof value.lastUpdatedAt === 'string' && value.lastUpdatedAt.trim().length > 0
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

// One /v3/browse outcome. The fetchPage batch aggregates these and
// collapses to a {type:'error'} envelope only when every URL hard-failed.
type BrowseOutcome =
  | { kind: 'ok'; url: string; data: { url: string; title?: string; content?: string; lastUpdatedAt?: string; crawledAt?: string } }
  | { kind: 'cold'; url: string }
  | { kind: 'fail'; url: string; httpStatus: number; message: string };

const browseOneUrl = async (
  httpFetch: typeof fetch,
  apiKey: string,
  url: string,
  maxLength: number,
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
        maxLength,
        liveCrawl: 'fallback',
        contentFormat: 'markdown',
        renderDynamicPages: true,
      }),
      ...(signal !== undefined ? { signal } : {}),
    }), signal);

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
        ...(typeof payload.lastUpdatedAt === 'string' ? { lastUpdatedAt: payload.lastUpdatedAt } : {}),
        ...(typeof payload.crawledAt === 'string' ? { crawledAt: payload.crawledAt } : {}),
      },
    };
  } catch (error) {
    return { kind: 'fail', url, httpStatus: 0, message: error instanceof Error ? error.message : String(error) };
  }
};

export const createMicrosoftWebIqWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const runWebSearch = async (
    query: string,
    request: WebSearchBackendRequest,
    limit: number,
    region: string | undefined,
    language: string | undefined,
  ): Promise<
    | { readonly type: 'ok'; readonly results: Extract<WebSearchBackendResult, { readonly type: 'ok' }>['results'] }
    | Extract<WebSearchBackendResult, { readonly type: 'error' }>
  > => {
    const body: Record<string, unknown> = {
      query: toMicrosoftQuery(request, query),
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
        const payload = await response.json();
        // Unexpected payload shape is a backend contract violation;
        // returning empty results would mask a real Microsoft Web IQ outage.
        if (!isJsonObject(payload) || !Array.isArray(payload.webResults)) {
          return {
            type: 'error',
            errorCode: 'unavailable',
            message: 'Microsoft Web IQ returned an unexpected payload shape; check provider status.',
          };
        }
        const results = payload.webResults.map(normalizeResult).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        return { type: 'ok', results: results.slice(0, limit) };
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

  const runImageSearch = async (
    query: string,
    request: WebSearchBackendRequest,
    limit: number,
    region: string | undefined,
    language: string | undefined,
  ): Promise<
    | { readonly type: 'ok'; readonly images: WebSearchImageResult[] }
    | Extract<WebSearchBackendResult, { readonly type: 'error' }>
  > => {
    const body: Record<string, unknown> = {
      query,
      maxResults: Math.min(limit, MICROSOFT_WEB_IQ_IMAGE_MAX_RESULTS),
    };
    if (region) body.region = region;
    if (language) body.language = language;

    try {
      const response = await fetchWithRetry(() => httpFetch(MICROSOFT_WEB_IQ_IMAGE_SEARCH_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-apikey': apiKey,
        },
        body: JSON.stringify(body),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      }), request.signal);

      if (response.ok) {
        const payload = await response.json();
        if (!isJsonObject(payload) || !Array.isArray(payload.imageResults)) {
          return {
            type: 'error',
            errorCode: 'unavailable',
            message: 'Microsoft Web IQ image search returned an unexpected payload shape; check provider status.',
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
        errorCode: httpStatusToErrorCode(response.status),
        message: message ?? `Microsoft Web IQ image search failed (HTTP ${response.status}).`,
      };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Microsoft Web IQ image search failed.',
      };
    }
  };

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const wantWeb = request.searchTypes?.web ?? true;
    const wantImages = request.searchTypes?.images ?? false;
    if (!wantWeb && !wantImages) {
      return { type: 'ok', results: [] };
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    const region = toMicrosoftRegion(request.userLocation);
    const language = extractPrimaryIso639_1(request.language);

    const [webOutcome, imageOutcome] = await Promise.all([
      wantWeb ? runWebSearch(validatedQuery.query, request, limit, region, language) : undefined,
      wantImages ? runImageSearch(validatedQuery.query, request, limit, region, language) : undefined,
    ]);

    if (webOutcome?.type === 'error') return webOutcome;
    if (imageOutcome?.type === 'error') return imageOutcome;

    return {
      type: 'ok',
      results: webOutcome?.results ?? [],
      ...(imageOutcome !== undefined ? { images: imageOutcome.images } : {}),
    };
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    if (request.urls.length === 0) {
      return { type: 'ok', pages: [], failures: [] };
    }

    const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
    const browseMaxLength = Math.min(
      MICROSOFT_WEB_IQ_BROWSE_MAX_LENGTH,
      Math.max(MICROSOFT_WEB_IQ_BROWSE_DEFAULT_MAX_LENGTH, maxBytes),
    );
    const outcomes = await Promise.all(
      request.urls.map(url => browseOneUrl(httpFetch, apiKey, url, browseMaxLength, request.signal)),
    );

    // Whole-batch failure (every URL transport-failed or 5xx) collapses
    // into one {type:'error'} envelope; 4xx/202 stay per-URL so one bad
    // URL doesn't poison the batch.
    const allHardFail = outcomes.every(outcome => outcome.kind === 'fail' && (outcome.httpStatus === 0 || outcome.httpStatus >= 500));
    if (allHardFail) {
      const first = outcomes[0] as Extract<BrowseOutcome, { kind: 'fail' }>;
      return { type: 'error', errorCode: 'unavailable', message: first.message };
    }

    const pages: Extract<WebSearchFetchPageResult, { type: 'ok' }>['pages'] = [];
    const failures: Extract<WebSearchFetchPageResult, { type: 'ok' }>['failures'] = [];

    for (const outcome of outcomes) {
      if (outcome.kind === 'ok') {
        const truncated = truncateUtf8(outcome.data.content ?? '', maxBytes);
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

      // 430 is the Browse-only "Too Many On-Demand Crawls" signal.
      const errorCode: WebSearchBackendErrorCode = outcome.httpStatus === 430
        ? 'too_many_requests'
        : httpStatusToErrorCode(outcome.httpStatus);
      failures.push({ url: outcome.url, errorCode, message: outcome.message });
    }

    return { type: 'ok', pages, failures };
  };

  return { search, fetchPage };
};
