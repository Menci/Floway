import { extractUrlHostname, normalizeDomainList } from '../domain-normalize.ts';
import type { SearchHit, SearchImage } from '../ir/result.ts';
import {
  DEFAULT_WEB_SEARCH_RESULT_COUNT,
  resolveFetchPageMaxBytes,
  type WebSearchBackend,
  type WebSearchBackendErrorResult,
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
  toWebSearchTextBlocks,
  validateWebSearchQuery,
} from './shared.ts';
import { truncateUtf8 } from './truncate.ts';
import { isJsonObject } from '@floway-dev/json-shared';

const JINA_SEARCH_URL = 'https://s.jina.ai/';
const JINA_READER_URL = 'https://r.jina.ai/';

// Per-result content cap (cl100k_base tokens) clipped server-side by
// `X-Max-Tokens` on s.jina.ai. Jina's default scrapes the full readability
// markdown of each result page, which can run into double-digit KB; capping
// to 500 tokens (~2 KB markdown) keeps each Jina result in the same size
// ballpark as Microsoft Web IQ's `passage` mode (~300-400 tokens) and
// Tavily's `basic` mode (~100 tokens / ~400 chars). 500 is also Jina's
// documented minimum — values below trigger `Rejected by validator (v) =>
// v >= 500`. Verified against jina-ai/reader's `tokenTrim` call sites in
// `src/services/snapshot-formatter.ts`; `X-Token-Budget` is the header that's
// silently ignored on search — `X-Max-Tokens` is not.
const JINA_SEARCH_MAX_TOKENS_PER_RESULT = 500;

// Hard cap on Jina's `count` query param (validated server-side as 0..20).
const JINA_SEARCH_MAX_COUNT = 20;

// Non-novelty language codes accepted by Jina's exact-match `hl` validator (omitting the 5 `xx-*` entries).
// https://github.com/jina-ai/reader/blob/a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974/src/3rd-party/serper-search.ts#L7
// https://github.com/jina-ai/reader/blob/a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974/src/api/searcher.ts#L121
const JINA_WORLD_LANGUAGES: ReadonlySet<string> = new Set([
  'af', 'ak', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bem', 'bn', 'bh', 'bs', 'br', 'bg', 'km',
  'ca', 'chr', 'ny', 'zh-cn', 'zh-tw', 'co', 'hr', 'cs', 'da', 'nl', 'en', 'eo', 'et', 'ee', 'fo',
  'tl', 'fi', 'fr', 'fy', 'gaa', 'gl', 'ka', 'de', 'el', 'gn', 'gu', 'ht', 'ha', 'haw', 'iw', 'hi',
  'hu', 'is', 'ig', 'id', 'ia', 'ga', 'it', 'ja', 'jw', 'kn', 'kk', 'rw', 'rn', 'kg', 'ko', 'kri',
  'ku', 'ckb', 'ky', 'lo', 'la', 'lv', 'ln', 'lt', 'loz', 'lg', 'ach', 'mk', 'mg', 'ms', 'ml', 'mt',
  'mi', 'mr', 'mfe', 'mo', 'mn', 'sr-ME', 'ne', 'pcm', 'nso', 'no', 'nn', 'oc', 'or', 'om', 'ps',
  'fa', 'pl', 'pt', 'pt-br', 'pt-pt', 'pa', 'qu', 'ro', 'rm', 'nyn', 'ru', 'gd', 'sr', 'sh', 'st',
  'tn', 'crs', 'sn', 'sd', 'si', 'sk', 'sl', 'so', 'es', 'es-419', 'su', 'sw', 'sv', 'tg', 'ta',
  'tt', 'te', 'th', 'ti', 'to', 'lua', 'tum', 'tr', 'tk', 'tw', 'ug', 'uk', 'ur', 'uz', 'vi', 'cy',
  'wo', 'xh', 'yi', 'yo', 'zu',
]);

const toJinaLanguage = (language: string | undefined): string | undefined => {
  if (language === undefined) return undefined;
  const normalized = language.trim().replace(/_/g, '-').toLowerCase();
  if (normalized === 'sr-me') return 'sr-ME';
  if (normalized === 'zh' || normalized === 'zh-hans' || normalized.startsWith('zh-hans-') || normalized === 'zh-cn' || normalized === 'zh-sg') {
    return 'zh-cn';
  }
  if (normalized === 'zh-hant' || normalized.startsWith('zh-hant-') || normalized === 'zh-tw' || normalized === 'zh-hk' || normalized === 'zh-mo') {
    return 'zh-tw';
  }
  if (normalized === 'he' || normalized.startsWith('he-')) return 'iw';
  if (JINA_WORLD_LANGUAGES.has(normalized)) return normalized;
  const primary = normalized.split('-')[0];
  return JINA_WORLD_LANGUAGES.has(primary) ? primary : undefined;
};

const normalizeImageSearchResult = (value: unknown): SearchImage | null => {
  if (!isJsonObject(value) || typeof value.imageUrl !== 'string' || value.imageUrl.trim().length === 0) {
    return null;
  }
  const imageUrl = value.imageUrl.trim();
  const sourceUrl = typeof value.url === 'string' && value.url.trim().length > 0 ? value.url.trim() : undefined;
  const title = typeof value.title === 'string' && value.title.trim().length > 0 ? value.title.trim() : undefined;
  const description = typeof value.description === 'string' && value.description.trim().length > 0
    ? value.description.trim()
    : undefined;
  const domain = extractUrlHostname(sourceUrl ?? imageUrl);
  return {
    imageUrl,
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(description !== undefined ? { description } : {}),
  };
};

interface JinaEnvelope {
  code: number;
  status?: number;
  data?: unknown;
  name?: string;
  message?: string;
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

// Jina accepts a single hostname per `X-Site` header, or multiple via the
// literal `", "` separator (comma + space). Anything else collapses to a
// single bogus hostname server-side; see `serper-search.ts:209` in
// jina-ai/reader.
const buildSiteHeader = (allowedDomains?: readonly string[]): string | undefined => {
  const normalized = normalizeDomainList(allowedDomains);
  return normalized.length > 0 ? normalized.join(', ') : undefined;
};

const normalizeSearchResult = (value: unknown): SearchHit | null => {
  if (!isJsonObject(value) || typeof value.title !== 'string' || typeof value.url !== 'string') {
    return null;
  }
  // `content` is the readability-extracted markdown (when present, capped to
  // JINA_SEARCH_MAX_TOKENS_PER_RESULT by `X-Max-Tokens`); `description` is
  // the SERP-level snippet that Jina always returns. Prefer the former, fall
  // back to the latter — matches what Tavily and Microsoft Web IQ hand
  // back as result-level `content`.
  const text = typeof value.content === 'string'
    ? value.content
    : typeof value.description === 'string'
      ? value.description
      : '';
  return {
    url: value.url,
    title: value.title,
    ...(typeof value.publishedTime === 'string' && value.publishedTime.trim().length > 0 ? { pageAge: value.publishedTime } : {}),
    content: toWebSearchTextBlocks(text),
  };
};

// Reader returns 200 with a single `data` object (or the wrapped envelope
// shape) — pull out the markdown content and the canonical post-redirect URL.
const extractReaderPage = (envelope: JinaEnvelope, requestedUrl: string): { url: string; title?: string; content: string } | null => {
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
  | { kind: 'ok'; requestedUrl: string; url: string; title?: string; content: string }
  | { kind: 'fail'; url: string; httpStatus?: number; message: string };

const readOneUrl = async (httpFetch: typeof fetch, apiKey: string, url: string, signal?: AbortSignal): Promise<ReadOutcome> => {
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

    const payload = await response.json();
    const envelope = parseEnvelope(payload);
    if (envelope === null) {
      return { kind: 'fail', url, httpStatus: response.status, message: 'Jina reader returned an unexpected payload shape.' };
    }

    const page = extractReaderPage(envelope, url);
    if (page === null) {
      return { kind: 'fail', url, httpStatus: response.status, message: envelope.message ?? 'Jina reader returned no content.' };
    }

    return { kind: 'ok', requestedUrl: url, ...page };
  } catch (error) {
    // Omitted `httpStatus` distinguishes a transport failure from a per-URL HTTP error.
    return { kind: 'fail', url, message: error instanceof Error ? error.message : String(error) };
  }
};

export const createJinaWebSearchBackend = (apiKey: string, deps?: { fetch?: typeof fetch }): WebSearchBackend => {
  const httpFetch = deps?.fetch ?? fetch;

  const runSearch = async (
    query: string,
    request: WebSearchBackendRequest,
    limit: number,
    searchType: 'web' | 'images',
  ): Promise<
    | { readonly type: 'ok'; readonly data: unknown[] }
    | WebSearchBackendErrorResult
  > => {
    // Jina's `SearcherHost.search` exposes `gl` and `hl` (plus `type=images`),
    // while date filters (`publishedAfter`/`publishedBefore`/`recencyDays`),
    // `blockedDomains`, and coordinates have no Jina counterpart and are omitted.
    // https://github.com/jina-ai/reader/blob/a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974/src/api/searcher.ts#L112-L125
    const params = new URLSearchParams({
      q: query,
      count: String(limit),
    });
    if (searchType === 'images') {
      params.set('type', 'images');
    }
    const country = request.userLocation?.country?.trim();
    if (country && /^[a-z]{2}$/i.test(country)) {
      params.set('gl', country.toLowerCase());
    }
    const hl = toJinaLanguage(request.language);
    if (hl !== undefined) {
      params.set('hl', hl);
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      'x-max-tokens': String(JINA_SEARCH_MAX_TOKENS_PER_RESULT),
    };
    // Use the search index's snippets without visiting result pages.
    // https://jina.ai/news/snippet-selection-and-url-ranking-in-deepsearch-deepresearch/
    if (request.indexOnly) headers['x-respond-with'] = 'no-content';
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

      const payload = await response.json().catch(() => null);
      const envelope = parseEnvelope(payload);

      if (!response.ok) {
        // Jina returns "no results" as an HTTP 4xx with `AssertionFailureError`.
        if (envelope !== null && isAssertionEmptyResults(envelope)) {
          return { type: 'ok', data: [] };
        }
        return {
          type: 'error',
          error: httpFailure(response.status, envelope?.message ?? `Jina search failed (HTTP ${response.status}).`),
        };
      }

      if (envelope === null || !Array.isArray(envelope.data)) {
        return {
          type: 'error',
          error: {
            code: 'unavailable',
            message: 'Jina search returned an unexpected payload shape; check provider status.',
          },
        };
      }

      return { type: 'ok', data: envelope.data };
    } catch (error) {
      return {
        type: 'error',
        error: {
          code: 'unavailable',
          message: error instanceof Error ? error.message : 'Jina search failed.',
        },
      };
    }
  };

  const search = async (request: WebSearchBackendRequest): Promise<WebSearchBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = Math.min(request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT, JINA_SEARCH_MAX_COUNT);
    const outcome = await runSearch(validatedQuery.query, request, limit, 'web');
    if (outcome.type === 'error') return outcome;

    const results = outcome.data
      .map(normalizeSearchResult)
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .slice(0, limit);
    return { type: 'ok', results };
  };

  const searchImages = async (request: WebSearchBackendRequest): Promise<WebSearchImageBackendResult> => {
    const validatedQuery = validateWebSearchQuery(request.query);
    if (validatedQuery.type === 'error') {
      return validatedQuery.result;
    }

    const limit = Math.min(request.maxResults ?? DEFAULT_WEB_SEARCH_RESULT_COUNT, JINA_SEARCH_MAX_COUNT);
    const outcome = await runSearch(validatedQuery.query, request, limit, 'images');
    if (outcome.type === 'error') return outcome;

    const images = outcome.data
      .map(normalizeImageSearchResult)
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .slice(0, limit);
    return { type: 'ok', images };
  };

  const fetchPage = async (request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult> => {
    if (request.urls.length === 0) {
      return { type: 'ok', pages: [], failures: [] };
    }

    const outcomes = await Promise.all(request.urls.map(url => readOneUrl(httpFetch, apiKey, url, request.signal)));

    // Whole-batch transport / 5xx failure collapses into one envelope —
    // mirrors Microsoft Web IQ's policy. Per-URL 4xx stays granular so
    // a single bad target doesn't poison the rest of the batch.
    const allHardFail = outcomes.every(outcome => outcome.kind === 'fail' && (outcome.httpStatus === undefined || outcome.httpStatus >= 500));
    if (allHardFail) {
      const first = outcomes[0] as Extract<ReadOutcome, { kind: 'fail' }>;
      return {
        type: 'error',
        error: first.httpStatus === undefined
          ? { code: 'unavailable', message: first.message }
          : httpFailure(first.httpStatus, first.message),
      };
    }

    const maxBytes = resolveFetchPageMaxBytes(request.maxBytes);
    const pages: Extract<WebSearchFetchPageResult, { type: 'ok' }>['pages'] = [];
    const failures: Extract<WebSearchFetchPageResult, { type: 'ok' }>['failures'] = [];

    for (const outcome of outcomes) {
      if (outcome.kind === 'ok') {
        const truncated = truncateUtf8(outcome.content, maxBytes);
        pages.push({
          url: outcome.url,
          requestedUrl: outcome.requestedUrl,
          ...(outcome.title !== undefined ? { title: outcome.title } : {}),
          content: truncated.content,
          truncated: truncated.truncated,
          fullContentBytes: truncated.fullContentBytes,
        });
        continue;
      }

      failures.push({
        url: outcome.url,
        error: outcome.httpStatus === undefined
          ? { code: 'unavailable', message: outcome.message }
          : httpFailure(outcome.httpStatus, outcome.message),
      });
    }

    return { type: 'ok', pages, failures };
  };

  return { search, searchImages, fetchPage };
};
