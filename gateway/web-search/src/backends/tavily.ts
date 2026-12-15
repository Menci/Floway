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
  extractUrlHostname,
  extractWebSearchBackendErrorMessage,
  httpStatusToErrorCode,
  parseIsoDateMs,
  resolveFetchPageMaxBytes,
  toIsoDateYmd,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/protocols/common';

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
// Tavily Extract batches multiple URLs in one POST so the shim's
// open-page step costs one upstream call per turn.
//   https://docs.tavily.com/documentation/api-reference/extract
const TAVILY_EXTRACT_URL = 'https://api.tavily.com/extract';

// Tavily accepts `include_domains` / `exclude_domains` as bare
// hostnames. Returning `undefined` for an empty list omits the field
// entirely, matching how Tavily distinguishes "no filter" from "filter
// to empty set".
const tavilyDomainList = (domains?: string[]): string[] | undefined => {
  const normalized = normalizeDomainList(domains);
  return normalized.length > 0 ? normalized : undefined;
};

const normalizeResult = (value: unknown): Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }

  return {
    source: value.url,
    title: value.title,
    ...(typeof value.published_date === 'string' && value.published_date.trim().length > 0 ? { pageAge: value.published_date } : {}),
    content: toWebSearchTextBlocks(value.content),
  };
};

// https://docs.tavily.com/documentation/api-reference/endpoint/search
const collectTavilyImages = (
  payload: Record<string, unknown>,
  limit: number,
): WebSearchImageResult[] => {
  const images: WebSearchImageResult[] = [];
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
  if (Array.isArray(payload.results)) {
    for (const rawResult of payload.results) {
      if (!isJsonObject(rawResult) || !Array.isArray(rawResult.images)) continue;
      const sourceUrl = typeof rawResult.url === 'string' ? rawResult.url : undefined;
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
  }

  if (Array.isArray(payload.images)) {
    for (const entry of payload.images) {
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
    const includeDomains = tavilyDomainList(request.allowedDomains);
    const excludeDomains = tavilyDomainList(request.blockedDomains);
    const body: Record<string, unknown> = {
      query: validatedQuery.query,
      max_results: limit,
    };
    if (typeof request.userLocation?.country === 'string' && request.userLocation.country.trim().length > 0) {
      body.country = request.userLocation.country.trim();
    }
    if (includeDomains) {
      body.include_domains = includeDomains;
    }
    if (excludeDomains) {
      body.exclude_domains = excludeDomains;
    }
    if (wantImages) {
      body.include_images = true;
      body.include_image_descriptions = true;
    }

    // Tavily supports either exact `start_date`/`end_date` (`YYYY-MM-DD`) or
    // relative `time_range` (`day`/`week`/`month`/`year`), not both at once.
    // `language` and `userLocation.coordinates` have no Tavily counterpart and are omitted.
    // https://docs.tavily.com/documentation/api-reference/endpoint/search
    const afterMs = parseIsoDateMs(request.publishedAfter);
    const beforeMs = parseIsoDateMs(request.publishedBefore);
    const hasExactRange = (afterMs !== undefined || beforeMs !== undefined)
      && (afterMs === undefined || beforeMs === undefined || afterMs <= beforeMs);
    if (hasExactRange) {
      const startDate = toIsoDateYmd(request.publishedAfter);
      const endDate = toIsoDateYmd(request.publishedBefore);
      if (startDate !== undefined) body.start_date = startDate;
      if (endDate !== undefined) body.end_date = endDate;
    } else if (request.recencyDays !== undefined) {
      body.time_range = request.recencyDays <= 1
        ? 'day'
        : request.recencyDays <= 7
          ? 'week'
          : request.recencyDays <= 30
            ? 'month'
            : 'year';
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
      const results = wantWeb
        ? payload.results.map(normalizeResult).filter((entry): entry is NonNullable<typeof entry> => entry !== null).slice(0, limit)
        : [];
      const images = wantImages ? collectTavilyImages(payload, limit) : undefined;

      return {
        type: 'ok',
        results,
        ...(images !== undefined ? { images } : {}),
      };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Tavily search failed.',
      };
    }
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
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

      const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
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

  return { search, fetchPage };
};
