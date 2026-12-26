import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  type WebSearchBackend,
  type WebSearchBackendErrorCode,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
} from '../types.ts';
import {
  extractWebSearchBackendErrorMessage,
  httpStatusToErrorCode,
  resolveFetchPageMaxBytes,
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/json-shared';

const KEENABLE_SEARCH_URL = 'https://api.keenable.ai/v1/search';
const KEENABLE_FETCH_URL = 'https://api.keenable.ai/v1/fetch';

const normalizeSearchResult = (value: unknown): Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }
  return {
    source: value.url,
    title: value.title,
    ...(typeof value.published_at === 'string' && value.published_at.trim().length > 0 ? { pageAge: value.published_at } : {}),
    content: toWebSearchTextBlocks(typeof value.snippet === 'string' ? value.snippet : ''),
  };
};

export const createKeenableWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT;
    try {
      const response = await httpFetch(KEENABLE_SEARCH_URL, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query: validatedQuery.query,
          max_results: limit,
        }),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });

      if (!response.ok) {
        const message = await extractWebSearchBackendErrorMessage(response);
        const errorCode: WebSearchBackendErrorCode = httpStatusToErrorCode(response.status);
        return {
          type: 'error',
          errorCode,
          message: message ?? `Keenable search failed (HTTP ${response.status}).`,
        };
      }

      const payload = await response.json();
      if (!isJsonObject(payload) || !Array.isArray(payload.results)) {
        return {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Keenable search returned an unexpected payload.',
        };
      }

      const results = payload.results
        .map(normalizeSearchResult)
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .slice(0, limit);

      return { type: 'ok', results };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Keenable search failed.',
      };
    }
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
    try {
      const response = await httpFetch(KEENABLE_FETCH_URL, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ urls: request.urls }),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });

      if (!response.ok) {
        const message = await extractWebSearchBackendErrorMessage(response);
        const errorCode: WebSearchBackendErrorCode = httpStatusToErrorCode(response.status);
        return {
          type: 'error',
          errorCode,
          message: message ?? `Keenable fetch failed (HTTP ${response.status}).`,
        };
      }

      const payload = await response.json();
      if (!isJsonObject(payload) || !Array.isArray(payload.results)) {
        return {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Keenable fetch returned an unexpected payload.',
        };
      }

      const pages: Extract<WebSearchFetchPageResult, { type: 'ok' }>['pages'] = [];
      const failures: Extract<WebSearchFetchPageResult, { type: 'ok' }>['failures'] = [];

      for (const entry of payload.results) {
        if (!isJsonObject(entry) || typeof entry.url !== 'string') continue;
        if (entry.status === 'ok') {
          const truncated = truncateUtf8(typeof entry.content === 'string' ? entry.content : '', maxBytes);
          pages.push({
            url: entry.url,
            ...(typeof entry.title === 'string' && entry.title.length > 0 ? { title: entry.title } : {}),
            content: truncated.content,
            truncated: truncated.truncated,
            fullContentBytes: truncated.fullContentBytes,
          });
        } else {
          const errObj = isJsonObject(entry.error) ? entry.error : null;
          const errMsg = errObj && typeof errObj.message === 'string' && errObj.message.length > 0
            ? errObj.message
            : typeof entry.status === 'string'
              ? `Keenable fetch returned status ${entry.status}.`
              : undefined;
          failures.push({
            url: entry.url,
            errorCode: 'unavailable',
            ...(errMsg !== undefined ? { message: errMsg } : {}),
          });
        }
      }

      return { type: 'ok', pages, failures };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Keenable fetch failed.',
      };
    }
  };

  return { search, fetchPage };
};
