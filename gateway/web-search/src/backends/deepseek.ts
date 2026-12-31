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
  httpFailure,
  resolveWebSearchDateFilter,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject, type JsonObject } from '@floway-dev/json-shared';

// https://api-docs.deepseek.com/zh-cn/api/search/
const SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
const MAX_COUNT = 50;
// https://api-docs.deepseek.com/zh-cn/api/fetch/
const FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
const DAY_MS = 86_400_000;

// Only text searches support query operators. The session also checks the returned URLs.
// https://api-docs.deepseek.com/zh-cn/guides/search/
const textQuery = (query: string, request: WebSearchBackendRequest): string => {
  const parts = [query];
  const sites = normalizeDomainList(request.allowedDomains).map(domain => `site:${domain}`);
  if (sites.length > 0) parts.push(sites.join(' OR '));
  for (const domain of normalizeDomainList(request.blockedDomains)) parts.push(`-site:${domain}`);
  const language = request.language?.trim().split(/[-_]/)[0].toLowerCase();
  if (language && /^[a-z]{2}$/.test(language)) parts.push(`lang:${language}`);
  const dates = resolveWebSearchDateFilter(request);
  if (dates?.kind === 'range') {
    // The IR includes both endpoints. Keep both boundary days in these date-only hints.
    if (dates.afterMs !== undefined) parts.push(`after:${new Date(dates.afterMs - DAY_MS).toISOString().slice(0, 10)}`);
    if (dates.beforeMs !== undefined) parts.push(`before:${new Date(dates.beforeMs + DAY_MS).toISOString().slice(0, 10)}`);
  } else if (request.recencyDays !== undefined) {
    const since = new Date(Date.now() - request.recencyDays * DAY_MS);
    if (since.getUTCFullYear() > 0) parts.push(`after:${since.toISOString().slice(0, 10)}`);
  }
  return parts.join(' ');
};

const isSearchResult = (item: unknown): item is JsonObject & { url: string; title: string } =>
  isJsonObject(item) && typeof item.url === 'string' && item.url.trim() !== '' && typeof item.title === 'string';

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
      const response = await httpFetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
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
    const validated = validateWebSearchQuery(request.query);
    if (validated.type === 'error') return validated.result;
    const query = type === 'text' ? textQuery(validated.query, request) : validated.query;
    const count = Math.min(request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT, MAX_COUNT);
    const response = await post(SEARCH_URL, { type, query, count }, request.signal);
    if (response.type === 'error') return { type: 'error', error: response.error } as const;
    const { results } = response.payload;
    if (response.payload.type !== type || !Array.isArray(results) || !results.every(isSearchResult)) {
      return failure('DeepSeek returned invalid search results.');
    }
    return { type: 'ok', results: results.slice(0, count) } as const;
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
      const results = response.results.map(item => ({
        url: item.url,
        title: item.title,
        content: toWebSearchTextBlocks(nonEmpty(item.summary) ?? item.snippet),
        ...(typeof item.date === 'string' && item.date ? { pageAge: item.date } : {}),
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
        const original = nonEmpty(image.originurl);
        const imageUrl = original ?? nonEmpty(image.url) ?? nonEmpty(image.thumbnail_url);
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
      return { type: 'ok', images };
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
