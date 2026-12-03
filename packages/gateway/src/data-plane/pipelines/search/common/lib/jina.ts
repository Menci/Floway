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
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
  type WebSearchFetchPageRequest,
  type WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';

// https://jina.ai/reader/#search
const JINA_SEARCH_URL = 'https://s.jina.ai/';
const JINA_READER_URL = 'https://r.jina.ai/';

// Jina's documented minimum for `X-Max-Tokens` (values below 500 fail
// server-side validation) while keeping per-result markdown bounded.
const JINA_SEARCH_MAX_TOKENS_PER_RESULT = 500;

// Server-side upper bound on Jina's `count` query parameter (0..20).
const JINA_SEARCH_MAX_COUNT = 20;

interface JinaEnvelope {
  readonly code: number;
  readonly status?: number;
  readonly data?: unknown;
  readonly name?: string;
  readonly message?: string;
}

interface JinaSearchEntry {
  url: string;
  title: string;
  content?: string;
  description?: string;
  publishedTime?: string;
}

const parseEnvelope = (payload: unknown): JinaEnvelope | null => {
  if (!isJsonObject(payload)) return null;
  if (typeof payload.code !== 'number') return null;
  return {
    code: payload.code,
    ...(typeof payload.status === 'number' ? { status: payload.status } : {}),
    data: payload.data,
    ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
    ...(typeof payload.message === 'string' ? { message: payload.message } : {}),
  };
};

const isAssertionEmptyResults = (envelope: JinaEnvelope): boolean =>
  envelope.name === 'AssertionFailureError'
  && typeof envelope.message === 'string'
  && /no search results/i.test(envelope.message);

// Jina splits multiple hostnames in `X-Site` using the literal `", "` separator.
const buildSiteHeader = (allowedDomains?: readonly string[]): string | undefined => {
  const normalized = normalizeDomainList(allowedDomains);
  return normalized.length > 0 ? normalized.join(', ') : undefined;
};

const normalizeSearchResult = (
  value: unknown,
): Extract<WebSearchBackendResult, { readonly type: 'ok' }>['results'][number] | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }
  const entry = value as unknown as JinaSearchEntry;
  const text = entry.content ?? entry.description ?? '';
  return {
    source: entry.url,
    title: entry.title,
    ...(typeof entry.publishedTime === 'string' && entry.publishedTime.trim().length > 0
      ? { pageAge: entry.publishedTime }
      : {}),
    content: toWebSearchTextBlocks(text),
  };
};

const extractReaderPage = (
  envelope: JinaEnvelope,
  requestedUrl: string,
): { readonly url: string; readonly title?: string; readonly content: string } | null => {
  if (envelope.code !== 200 || !isJsonObject(envelope.data)) return null;
  const data = envelope.data;
  const url = typeof data.url === 'string' ? data.url : requestedUrl;
  const content = typeof data.content === 'string' ? data.content : '';
  if (typeof data.title === 'string' && data.title.length > 0) {
    return { url, title: data.title, content };
  }
  return { url, content };
};

type ReadOutcome =
  | { readonly kind: 'ok'; readonly url: string; readonly title?: string; readonly content: string }
  | { readonly kind: 'fail'; readonly url: string; readonly httpStatus: number; readonly message: string };

const readOneUrl = async (
  httpFetch: typeof fetch,
  apiKey: string,
  url: string,
  signal?: AbortSignal,
): Promise<ReadOutcome> => {
  try {
    const response = await fetchWithRetry(
      () => httpFetch(JINA_READER_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ url }),
        ...(signal !== undefined ? { signal } : {}),
      }),
      signal,
    );

    if (!response.ok) {
      const message = (await extractWebSearchBackendErrorMessage(response)) ?? `HTTP ${response.status}`;
      return { kind: 'fail', url, httpStatus: response.status, message };
    }

    const payload: unknown = await response.json();
    const envelope = parseEnvelope(payload);
    if (envelope === null) {
      return { kind: 'fail', url, httpStatus: response.status, message: 'Jina reader returned an unexpected payload shape.' };
    }

    const page = extractReaderPage(envelope, url);
    if (page === null) {
      return { kind: 'fail', url, httpStatus: response.status, message: envelope.message ?? 'Jina reader returned no content.' };
    }

    return { kind: 'ok', ...page };
  } catch (error) {
    return { kind: 'fail', url, httpStatus: 0, message: error instanceof Error ? error.message : String(error) };
  }
};

export const createJinaWebSearchBackend = (
  apiKey: string,
  deps?: { readonly fetch?: typeof fetch },
): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = Math.min(request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT, JINA_SEARCH_MAX_COUNT);
    const params = new URLSearchParams({
      q: validatedQuery.query,
      count: String(limit),
    });
    const country = request.userLocation?.country?.trim();
    if (country && /^[a-z]{2}$/i.test(country)) {
      params.set('gl', country.toLowerCase());
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      'x-max-tokens': String(JINA_SEARCH_MAX_TOKENS_PER_RESULT),
    };
    const siteHeader = buildSiteHeader(request.allowedDomains);
    if (siteHeader !== undefined) {
      headers['x-site'] = siteHeader;
    }

    try {
      const response = await httpFetch(`${JINA_SEARCH_URL}?${params.toString()}`, {
        method: 'GET',
        headers,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });

      const payload: unknown = await response.json().catch(() => null);
      const envelope = parseEnvelope(payload);

      if (!response.ok) {
        if (envelope !== null && isAssertionEmptyResults(envelope)) {
          return { type: 'ok', results: [] };
        }
        return {
          type: 'error',
          errorCode: httpStatusToErrorCode(response.status),
          message: envelope?.message ?? `Jina search failed (HTTP ${response.status}).`,
        };
      }

      if (envelope === null || !Array.isArray(envelope.data)) {
        return {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Jina search returned an unexpected payload shape; check provider status.',
        };
      }

      const results = envelope.data
        .map(normalizeSearchResult)
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .slice(0, limit);

      return { type: 'ok', results };
    } catch (error) {
      return {
        type: 'error',
        errorCode: 'unavailable',
        message: error instanceof Error ? error.message : 'Jina search failed.',
      };
    }
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    if (request.urls.length === 0) {
      return { type: 'ok', pages: [], failures: [] };
    }

    const outcomes = await Promise.all(request.urls.map(url => readOneUrl(httpFetch, apiKey, url, request.signal)));

    const allHardFail = outcomes.every(
      outcome => outcome.kind === 'fail' && (outcome.httpStatus === 0 || outcome.httpStatus >= 500),
    );
    if (allHardFail) {
      const first = outcomes[0] as Extract<ReadOutcome, { readonly kind: 'fail' }>;
      return { type: 'error', errorCode: 'unavailable', message: first.message };
    }

    const pages: Array<Extract<WebSearchFetchPageResult, { readonly type: 'ok' }>['pages'][number]> = [];
    const failures: Array<Extract<WebSearchFetchPageResult, { readonly type: 'ok' }>['failures'][number]> = [];

    for (const outcome of outcomes) {
      if (outcome.kind === 'ok') {
        const truncated = truncateUtf8(outcome.content, MAX_FETCH_PAGE_BYTES);
        pages.push({
          url: outcome.url,
          ...(outcome.title !== undefined ? { title: outcome.title } : {}),
          content: truncated.content,
          truncated: truncated.truncated,
          fullContentBytes: truncated.fullContentBytes,
        });
        continue;
      }

      failures.push({
        url: outcome.url,
        errorCode: httpStatusToErrorCode(outcome.httpStatus),
        message: outcome.message,
      });
    }

    return { type: 'ok', pages, failures };
  };

  return { search, fetchPage };
};
