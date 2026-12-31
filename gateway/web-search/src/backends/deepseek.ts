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
    if (dates.afterMs !== undefined) parts.push(`after:${new Date(dates.afterMs).toISOString().slice(0, 10)}`);
    if (dates.beforeMs !== undefined) parts.push(`before:${new Date(dates.beforeMs).toISOString().slice(0, 10)}`);
  } else if (request.recencyDays !== undefined) {
    const since = new Date(Date.now() - request.recencyDays * 86_400_000);
    if (since.getUTCFullYear() > 0) parts.push(`after:${since.toISOString().slice(0, 10)}`);
  }
  return parts.join(' ');
};

const unavailable = (message: string): WebSearchBackendErrorResult => ({
  type: 'error', error: { code: 'unavailable', message },
});

const isSearchResult = (item: unknown): item is JsonObject & { url: string; title: string } =>
  isJsonObject(item) && typeof item.url === 'string' && item.url.trim() !== '' && typeof item.title === 'string';

const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value : undefined;

export const createDeepSeekWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;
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
        return { type: 'error', error: httpFailure(response.status, message), status: response.status } as const;
      }
      const payload: unknown = await response.json();
      if (!isJsonObject(payload)) return unavailable('DeepSeek returned an invalid response.');
      return { type: 'ok', payload } as const;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return unavailable(error instanceof Error ? error.message : String(error));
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
      return unavailable('DeepSeek returned invalid search results.');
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
      const responses = await Promise.all(urls.map(url => post(FETCH_URL, { url }, signal)));
      const result: Extract<WebSearchFetchPageResult, { type: 'ok' }> = { type: 'ok', pages: [], failures: [] };
      for (const [index, response] of responses.entries()) {
        const url = urls[index];
        if (response.type === 'error') {
          result.failures.push({ url, error: response.error });
          continue;
        }
        const { title, content } = response.payload;
        if (typeof title !== 'string' || typeof content !== 'string') {
          result.failures.push({ url, error: unavailable('DeepSeek returned an invalid page.').error });
          continue;
        }
        result.pages.push({ url, requestedUrl: url, title, ...truncateUtf8(content, maxBytes) });
      }
      if (responses.length > 0 && responses.every(r => r.type === 'error' && (!('status' in r) || r.status >= 500))) {
        return { type: 'error', error: result.failures[0].error };
      }
      return result;
    },
  };
};
