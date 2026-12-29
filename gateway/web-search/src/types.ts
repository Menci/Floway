import type { SearchBackendErrorCode, SearchError } from './ir/error.ts';
import type { SearchFilters } from './ir/request.ts';
import type { SearchHit, SearchImage } from './ir/result.ts';
import type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export const DEFAULT_WEB_SEARCH_RESULT_COUNT = 10;

// Default per-page UTF-8 byte cap for `fetchPage` when `maxBytes` is omitted.
// Applied uniformly across backends to keep model-visible page output bounded
// regardless of upstream page size.
export const DEFAULT_FETCH_PAGE_MAX_BYTES = 10_240;

export const resolveFetchPageMaxBytes = (maxBytes: number | undefined): number => {
  if (maxBytes === undefined) return DEFAULT_FETCH_PAGE_MAX_BYTES;
  const floored = Math.floor(maxBytes);
  if (!Number.isFinite(maxBytes) || floored <= 0) {
    throw new RangeError(`maxBytes must be a positive finite number: ${String(maxBytes)}.`);
  }
  return floored;
};

interface RedirectDestination {
  // Only set for a redirect link. null means the provider didn't identify the destination.
  readonly destinationHost?: string | null;
}

export type WebSearchBackendHit = SearchHit & RedirectDestination;
export type WebSearchBackendImage = SearchImage & RedirectDestination;

export interface WebSearchBackendRequest extends SearchFilters {
  readonly query: string;
  // Defaults to `DEFAULT_WEB_SEARCH_RESULT_COUNT` when omitted.
  readonly maxResults?: number;
  // Backends may bucket recency into coarser provider ranges or omit unsupported date filters.
  readonly recencyDays?: number;
  readonly signal?: AbortSignal;
}

export type WebSearchBackendFailure = SearchError<SearchBackendErrorCode>;

export type WebSearchBackendErrorResult = { readonly type: 'error'; readonly error: WebSearchBackendFailure };

export type WebSearchBackendResult =
  | { readonly type: 'ok'; readonly results: readonly WebSearchBackendHit[] }
  | WebSearchBackendErrorResult;

export type WebSearchImageBackendResult =
  | { readonly type: 'ok'; readonly images: readonly WebSearchBackendImage[] }
  | WebSearchBackendErrorResult;

export interface WebSearchPreviewResult {
  title: string;
  url: string;
  pageAge?: string;
  previewText: string;
}

export interface WebSearchFetchPageRequest {
  urls: string[];
  // Per-page UTF-8 byte cap; defaults to `DEFAULT_FETCH_PAGE_MAX_BYTES` when omitted.
  maxBytes?: number | undefined;
  // See WebSearchBackendRequest.signal — same semantics: providers
  // must thread this into their underlying fetch / sleep so a
  // disconnected client cancels in-flight upstream work.
  signal?: AbortSignal | undefined;
}

export type WebSearchFetchPageResult =
  | {
    type: 'ok';
    pages: Array<{
      url: string;
      // Set by fan-out backends that fetch each URL individually; batch APIs may report only final URLs.
      requestedUrl?: string;
      title?: string;
      content: string;
      truncated: boolean;
      fullContentBytes: number;
    }>;
    failures: Array<{ readonly url: string; readonly error: WebSearchBackendFailure }>;
  }
  | WebSearchBackendErrorResult;

// Searches must honor `request.indexOnly`. Whole-page retrieval without a live
// fallback requires explicit support via `fetchIndexedPage`.
export interface WebSearchBackend {
  search(request: WebSearchBackendRequest): Promise<WebSearchBackendResult>;
  searchImages(request: WebSearchBackendRequest): Promise<WebSearchImageBackendResult>;
  fetchPage(request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult>;
  fetchIndexedPage?(request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult>;
}

export type ConfiguredWebSearchBackend =
  | { type: 'disabled' }
  | { type: 'missing-credential'; backend: WebSearchBackendName }
  | {
    type: 'enabled';
    backend: WebSearchBackendName;
    impl: WebSearchBackend;
  };

export type WebSearchConfigConnectionTestResult =
  | {
    ok: true;
    backend: WebSearchConfig['backend'];
    query: string;
    results: WebSearchPreviewResult[];
  }
  | {
    ok: false;
    backend: WebSearchConfig['backend'];
    query: string;
    error: { code: string; message: string };
  };
