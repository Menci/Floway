import { extractUrlHostname, normalizeDomainList } from '../domain-normalize.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  type WebSearchBackend,
  type WebSearchBackendErrorResult,
  type WebSearchBackendRequest,
  type WebSearchFetchPageResult,
} from '../types.ts';
import {
  extractWebSearchBackendErrorMessage,
  fetchWithRetry,
  httpFailure,
  type ResolvedWebSearchDateFilter,
  resolveWebSearchDateFilter,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject, type JsonObject } from '@floway-dev/json-shared';

// https://api-docs.deepseek.com/zh-cn/api/search/
const SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
const MAX_COUNT = 50;
const MAX_QUERY_LENGTH = 10_000;
// https://api-docs.deepseek.com/zh-cn/api/fetch/
const FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
const DAY_MS = 86_400_000;

// DeepSeek reports publication dates in UTC+08:00. A query with the same
// after: and before: date returns results published on that day.
// https://api-docs.deepseek.com/zh-cn/guides/search/
const DATE_OFFSET_MS = 8 * 60 * 60 * 1000;
type DateRange = Extract<ResolvedWebSearchDateFilter, { kind: 'range' }>;

const searchDates = (request: WebSearchBackendRequest): DateRange | undefined => {
  const dates = resolveWebSearchDateFilter(request);
  if (dates?.kind === 'range') return dates;
  if (request.recencyDays === undefined) return undefined;
  const now = Date.now();
  const today = Math.floor((now + DATE_OFFSET_MS) / DAY_MS);
  return { kind: 'range', afterMs: (today - request.recencyDays) * DAY_MS - DATE_OFFSET_MS, beforeMs: now };
};

// Only text searches support query operators. The session also checks the returned URLs.
// https://api-docs.deepseek.com/zh-cn/guides/search/
const textQuery = (query: string, request: WebSearchBackendRequest, dates: DateRange | undefined): string => {
  const domains: string[] = [];
  const sites = normalizeDomainList(request.allowedDomains).map(domain => `site:${domain}`);
  if (sites.length > 0) domains.push(sites.join(' OR '));
  for (const domain of normalizeDomainList(request.blockedDomains)) domains.push(`-site:${domain}`);
  const parts: string[] = [];
  const language = request.language?.trim().split(/[-_]/)[0].toLowerCase();
  if (language && /^[a-z]{2}$/.test(language)) parts.push(`lang:${language}`);
  for (const [operator, ms] of [['after', dates?.afterMs], ['before', dates?.beforeMs]] as const) {
    if (ms === undefined) continue;
    const day = new Date(ms + DATE_OFFSET_MS);
    const year = day.getUTCFullYear();
    if (year >= 1 && year <= 9999) parts.push(`${operator}:${day.toISOString().slice(0, 10)}`);
  }
  const full = [query, ...domains, ...parts].join(' ');
  return full.length <= MAX_QUERY_LENGTH ? full : [query, ...parts].join(' ');
};

const isWebUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
};

// DeepSeek uses null for unknown dates. Date.parse alone accepts bare numbers
// and normalizes invalid days such as February 30.
// https://api-docs.deepseek.com/zh-cn/api/search/
const PUBLICATION_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const isPublicationDate = (date: unknown): boolean => {
  if (date === null) return true;
  if (typeof date !== 'string' || !PUBLICATION_TIMESTAMP.test(date)) return false;
  return Number.isFinite(Date.parse(date)) && new Date(date.slice(0, 10)).getUTCDate() === Number(date.slice(8, 10));
};

const isSearchResult = (item: unknown): item is JsonObject & { url: string; title: string; date: string | null } =>
  isJsonObject(item) && isWebUrl(item.url) && typeof item.title === 'string' && isPublicationDate(item.date);

const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined;

export const createDeepSeekWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;
  const failure = (detail: string, status?: number): WebSearchBackendErrorResult & { status?: number } => {
    const message = apiKey ? detail.replaceAll(apiKey, '[REDACTED]') : detail;
    return status === undefined
      ? { type: 'error', error: { code: 'unavailable', message } }
      : { type: 'error', error: httpFailure(status, message), status };
  };

  const post = async (endpoint: string, body: JsonObject, signal?: AbortSignal) => {
    try {
      const response = await fetchWithRetry(() => httpFetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      }), signal);
      if (!response.ok) {
        const message = await extractWebSearchBackendErrorMessage(response) ?? `DeepSeek returned HTTP ${response.status}.`;
        return failure(message, response.status);
      }
      const payload: unknown = await response.json();
      if (!isJsonObject(payload)) return failure('DeepSeek returned an invalid response.');
      return { type: 'ok', payload } as const;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  const runSearch = async (request: WebSearchBackendRequest, type: 'text' | 'text_to_image') => {
    const validated = validateWebSearchQuery(request.query, request.maxResults);
    if (validated.type === 'error') return validated.result;
    const dates = searchDates(request);
    const query = type === 'text' ? textQuery(validated.query, request, dates) : validated.query;
    const count = Math.min(request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT, MAX_COUNT);
    const response = await post(SEARCH_URL, { type, query, count }, request.signal);
    if (response.type === 'error') return { type: 'error', error: response.error } as const;
    const { results } = response.payload;
    if (response.payload.type !== type || !Array.isArray(results)) {
      return failure('DeepSeek returned invalid search results.');
    }
    const valid = results.filter(isSearchResult);
    if (results.length && !valid.length) return failure('DeepSeek returned no usable search results.');
    const matching = dates === undefined ? valid : valid.filter(item => {
      if (item.date === null) return false;
      const published = Date.parse(item.date);
      // DeepSeek often reports only a day, encoded as midnight in UTC+08:00.
      // Keep overlapping days while respecting more precise publication times.
      // https://api-docs.deepseek.com/zh-cn/api/search/
      const dayOnly = (published + DATE_OFFSET_MS) % DAY_MS === 0;
      const end = dayOnly ? published + DAY_MS - 1 : published;
      return (dates.afterMs === undefined || end >= dates.afterMs)
        && (dates.beforeMs === undefined || published <= dates.beforeMs);
    });
    return { type: 'ok', results: matching, count } as const;
  };

  return {
    // Search has no index-only mode. Fetch returns only the title and Markdown.
    // https://api-docs.deepseek.com/zh-cn/api/search/
    // https://api-docs.deepseek.com/zh-cn/api/fetch/
    supportsIndexOnly: false,
    reportsFinalUrl: false,
    async search(request) {
      const response = await runSearch(request, 'text');
      if (response.type === 'error') return response;
      const results = response.results.slice(0, response.count).map(item => ({
        url: item.url,
        title: item.title,
        content: toWebSearchTextBlocks(nonEmpty(item.summary) ?? item.snippet),
        ...(item.date === null ? {} : { pageAge: item.date }),
      }));
      return { type: 'ok', results };
    },
    async searchImages(request) {
      const response = await runSearch(request, 'text_to_image');
      if (response.type === 'error') return response;
      const images = response.results.flatMap(({ image, url, title }) => {
        if (!isJsonObject(image)) return [];
        // Temporary image links hide the original host. Reject them under domain restrictions.
        // https://api-docs.deepseek.com/zh-cn/guides/search/
        const original = isWebUrl(image.originurl) ? image.originurl : undefined;
        const imageUrl = original ?? [image.url, image.thumbnail_url].find(isWebUrl);
        if (!imageUrl) return [];
        const domain = extractUrlHostname(url);
        const description = nonEmpty(image.image_alt);
        return [{
          imageUrl, sourceUrl: url, title,
          ...(domain ? { domain } : {}),
          ...(description ? { description } : {}),
          ...(original ? {} : { destinationHost: null }),
        }];
      });
      if (response.results.length && !images.length) {
        // The original reference may be relative and both temporary links can be null.
        // https://api-docs.deepseek.com/zh-cn/api/search/
        const allUnlinked = response.results.every(({ image }) => isJsonObject(image)
          && (image.originurl == null || typeof image.originurl === 'string')
          && image.url === null && image.thumbnail_url === null);
        if (!allUnlinked) return failure('DeepSeek returned no usable images.');
      }
      return { type: 'ok', images: images.slice(0, response.count) };
    },
    async fetchPage({ urls, maxBytes, signal }) {
      // Truncate each page before waiting for the slowest URL in the batch.
      const responses = await Promise.all(urls.map(async url => {
        const response = await post(FETCH_URL, { url }, signal);
        if (response.type === 'error') return response;
        const { title, content } = response.payload;
        if (typeof title !== 'string' || typeof content !== 'string') {
          return failure('DeepSeek returned an invalid page.');
        }
        return { type: 'ok', page: { url, requestedUrl: url, title, ...truncateUtf8(content, maxBytes) } } as const;
      }));
      const result: Extract<WebSearchFetchPageResult, { type: 'ok' }> = { type: 'ok', pages: [], failures: [] };
      for (const [index, response] of responses.entries()) {
        if (response.type === 'ok') result.pages.push(response.page);
        else result.failures.push({ url: urls[index], error: response.error });
      }
      // Keep client errors per URL, matching the other single-page backends.
      if (responses.length > 0 && responses.every(r => r.type === 'error' && (r.status === undefined || r.status >= 500))) {
        return { type: 'error', error: result.failures[0].error };
      }
      return result;
    },
  };
};
