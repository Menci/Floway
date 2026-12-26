import { extractUrlHostname, normalizeDomainList } from '../domain-normalize.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
  type WebSearchBackend,
  type WebSearchBackendErrorCode,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchImageBackendResult,
  type SearchImage,
} from '../types.ts';
import {
  extractWebSearchBackendErrorMessage,
  httpStatusToErrorCode,
  resolveFetchPageMaxBytes,
  resolveWebSearchDateFilter,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
  type WebSearchBackendErrorResult,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/json-shared';

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
// Tavily Extract batches multiple URLs in one POST so the shim's
// open-page step costs one upstream call per turn.
//   https://docs.tavily.com/documentation/api-reference/extract
const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';

// Tavily accepts `include_domains` / `exclude_domains` as bare
// hostnames. Returning `undefined` for an empty list omits the field
// entirely, matching how Tavily distinguishes "no filter" from "filter
// to empty set".
const tavilyDomainList = (domains?: readonly string[]): string[] | undefined => {
  const normalized = normalizeDomainList(domains);
  return normalized.length > 0 ? normalized : undefined;
};

// Tavily accepts ISO 639-1 codes (including `zh-cn` / `zh-tw`).
// https://docs.tavily.com/documentation/api-reference/endpoint/search
const toTavilyLanguage = (language: string | undefined): string | undefined => {
  if (language === undefined) return undefined;
  const normalized = language.trim().replace(/_/g, '-').toLowerCase();
  if (normalized === 'zh' || normalized === 'zh-hans' || normalized.startsWith('zh-hans-') || normalized === 'zh-cn' || normalized === 'zh-sg') {
    return 'zh-cn';
  }
  if (normalized === 'zh-hant' || normalized.startsWith('zh-hant-') || normalized === 'zh-tw' || normalized === 'zh-hk' || normalized === 'zh-mo') {
    return 'zh-tw';
  }
  const primary = normalized.split('-')[0];
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
};

const normalizeResult = (value: unknown): Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }

  return {
    url: value.url,
    title: value.title,
    ...(typeof value.published_date === 'string' && value.published_date.trim().length > 0 ? { publishedAt: value.published_date } : {}),
    ...(typeof value.score === 'number' ? { score: value.score } : {}),
    content: toWebSearchTextBlocks(value.content),
  };
};

// https://docs.tavily.com/documentation/api-reference/endpoint/search
const collectTavilyImages = (
  results: readonly unknown[],
  rawImages: unknown,
  limit: number,
): SearchImage[] => {
  const images: SearchImage[] = [];
  const seen = new Set<string>();
  const pushImage = (
    imageUrl: string,
    opts?: { readonly sourceUrl?: string; readonly title?: string; readonly description?: string },
  ): void => {
    const trimmed = imageUrl.trim();
    if (trimmed.length === 0 || seen.has(trimmed) || images.length >= limit) return;
    seen.add(trimmed);
    const domain = extractUrlHostname(opts?.sourceUrl ?? trimmed);
    images.push({
      imageUrl: trimmed,
      ...(opts?.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
      ...(opts?.title ? { title: opts.title } : {}),
      ...(domain !== undefined ? { domain } : {}),
      ...(opts?.description ? { description: opts.description } : {}),
    });
  };

  const readImageEntry = (
    entry: unknown,
    sourceMeta?: { readonly sourceUrl?: string; readonly title?: string },
  ): void => {
    if (typeof entry === 'string') {
      pushImage(entry, sourceMeta);
      return;
    }
    if (!isJsonObject(entry) || typeof entry.url !== 'string') return;
    const description = typeof entry.description === 'string' && entry.description.trim().length > 0
      ? entry.description.trim()
      : undefined;
    pushImage(entry.url, {
      ...sourceMeta,
      ...(description !== undefined ? { description } : {}),
    });
  };

  // Prefer per-result images first because they carry the hosting page URL and title.
  for (const rawResult of results) {
    if (!isJsonObject(rawResult) || !Array.isArray(rawResult.images)) continue;
    const sourceUrl = typeof rawResult.url === 'string' && rawResult.url.trim().length > 0
      ? rawResult.url.trim()
      : undefined;
    const title = typeof rawResult.title === 'string' && rawResult.title.trim().length > 0
      ? rawResult.title.trim()
      : undefined;
    for (const entry of rawResult.images) {
      readImageEntry(entry, {
        ...(sourceUrl !== undefined ? { sourceUrl } : {}),
        ...(title !== undefined ? { title } : {}),
      });
    }
  }

  if (Array.isArray(rawImages)) {
    for (const entry of rawImages) {
      readImageEntry(entry);
    }
  }

  return images;
};

interface TavilyExtractResultEntry {
  url: string;
  raw_content?: string;
  title?: string;
}

interface TavilyExtractFailedEntry {
  url: string;
  error?: string;
}

export const createTavilyWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const executeTavilySearch = async (
    request: WebSearchBackendRequest,
    includeImages: boolean,
  ): Promise<
    | { readonly type: 'ok'; readonly results: unknown[]; readonly images: unknown; readonly limit: number }
    | WebSearchBackendErrorResult
  > => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    const includeDomains = tavilyDomainList(request.allowedDomains);
    const excludeDomains = tavilyDomainList(request.blockedDomains);
    const language = toTavilyLanguage(request.language);
    const body: Record<string, unknown> = {
      query: validatedQuery.query,
      max_results: limit,
    };
    if (typeof request.userLocation?.country === 'string' && request.userLocation.country.trim().length > 0) {
      body.country = request.userLocation.country.trim();
    }
    if (language !== undefined) {
      body.language = language;
    }
    if (includeDomains) {
      body.include_domains = includeDomains;
    }
    if (excludeDomains) {
      body.exclude_domains = excludeDomains;
    }
    if (includeImages) {
      body.include_images = true;
      body.include_image_descriptions = true;
    }

    // Tavily accepts either `start_date`/`end_date` or `time_range`, not both at once.
    // https://docs.tavily.com/documentation/api-reference/endpoint/search
    const dateFilter = resolveWebSearchDateFilter(request);
    if (dateFilter?.kind === 'range') {
      if (dateFilter.afterMs !== undefined) body.start_date = new Date(dateFilter.afterMs).toISOString().slice(0, 10);
      if (dateFilter.beforeMs !== undefined) body.end_date = new Date(dateFilter.beforeMs).toISOString().slice(0, 10);
    } else if (dateFilter?.kind === 'relative') {
      body.time_range = dateFilter.range;
    }

    try {
      const response = await httpFetch(TAVILY_SEARCH_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });

      if (!response.ok) {
        const message = await extractWebSearchBackendErrorMessage(response);
        if (response.status === 429) {
          return {
            type: 'error',
            errorCode: httpStatusToErrorCode(response.status),
            message: message ?? 'Tavily rate limited the request.',
          };
        }

        if (response.status === 400) {
          return {
            type: 'error',
            errorCode: httpStatusToErrorCode(response.status),
            message: message ?? 'Tavily rejected the search query.',
          };
        }

        if (response.status === 413) {
          return {
            type: 'error',
            errorCode: httpStatusToErrorCode(response.status),
            message: message ?? 'Tavily rejected the request as too large.',
          };
        }

        return {
          type: 'error',
          errorCode: httpStatusToErrorCode(response.status),
          message: message ?? 'Tavily search failed.',
        };
      }

      const payload = await response.json();
      // Unexpected payload shape is a backend contract violation;
      // returning empty results would mask a real Tavily outage.
      if (!isJsonObject(payload) || !Array.isArray(payload.results)) {
        return {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Tavily returned an unexpected payload shape; check provider status.',
        };
      }

      return {
        type: 'ok',
        results: payload.results,
        images: payload.images,
        limit,
      };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Tavily search failed.',
      };
    }
  };

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const outcome = await executeTavilySearch(request, false);
    if (outcome.type === 'error') return outcome;
    const results = outcome.results
      .map(normalizeResult)
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .slice(0, outcome.limit);
    return { type: 'ok', results };
  };

  const searchImages = async (request: WebSearchBackendRequest): Promise<WebSearchImageBackendResult> => {
    const outcome = await executeTavilySearch(request, true);
    if (outcome.type === 'error') return outcome;
    return {
      type: 'ok',
      images: collectTavilyImages(outcome.results, outcome.images, outcome.limit),
    };
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
    try {
      const response = await httpFetch(TAVILY_EXTRACT_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          urls: request.urls,
          extract_depth: 'basic',
          format: 'markdown',
        }),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });

      if (!response.ok) {
        const message = await extractWebSearchBackendErrorMessage(response);
        const errorCode: WebSearchBackendErrorCode = httpStatusToErrorCode(response.status);
        // Tavily extract is one batch call, so non-2xx applies to the
        // whole batch. Per-URL granularity only comes through
        // `failed_results` inside a 200.
        return {
          type: 'error',
          errorCode,
          message: message ?? `Tavily extract failed (HTTP ${response.status}).`,
        };
      }

      const payload = await response.json();
      if (!isJsonObject(payload)) {
        return { type: 'error', errorCode: 'unavailable', message: 'Tavily extract returned an unexpected payload.' };
      }

      // 200 with neither `results` nor `failed_results` is a Tavily
      // outage masquerading as success. Tavily routinely omits one of
      // the two depending on outcome, so missing-one is fine; missing
      // both isn't.
      const resultsIsArray = Array.isArray(payload.results);
      const failedIsArray = Array.isArray(payload.failed_results);
      if (!resultsIsArray && !failedIsArray) {
        return {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Tavily extract returned an unexpected payload shape; check provider status.',
        };
      }

      const rawResults: TavilyExtractResultEntry[] = resultsIsArray
        ? (payload.results as unknown[]).filter((entry): entry is TavilyExtractResultEntry => isJsonObject(entry) && typeof entry.url === 'string')
        : [];
      const rawFailures: TavilyExtractFailedEntry[] = failedIsArray
        ? (payload.failed_results as unknown[]).filter((entry): entry is TavilyExtractFailedEntry => isJsonObject(entry) && typeof entry.url === 'string')
        : [];

      const pages = rawResults.map(entry => {
        const truncated = truncateUtf8(typeof entry.raw_content === 'string' ? entry.raw_content : '', maxBytes);
        return {
          url: entry.url,
          ...(typeof entry.title === 'string' && entry.title.length > 0 ? { title: entry.title } : {}),
          content: truncated.content,
          truncated: truncated.truncated,
          fullContentBytes: truncated.fullContentBytes,
        };
      });

      const failures = rawFailures.map(entry => ({
        url: entry.url,
        errorCode: 'unavailable' as const,
        ...(typeof entry.error === 'string' && entry.error.length > 0 ? { message: entry.error } : {}),
      }));

      return { type: 'ok', pages, failures };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Tavily extract failed.',
      };
    }
  };

  return { search, searchImages, fetchPage };
};
