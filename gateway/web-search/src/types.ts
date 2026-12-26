import type { WebSearchBackendErrorCode } from './ir/error.ts';
import type { SearchFilters } from './ir/request.ts';
import type { SearchHit, SearchImage } from './ir/result.ts';
import type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export type { WebSearchBackendErrorCode } from './ir/error.ts';
export type { SearchImage } from './ir/result.ts';
export type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export const DEFAULT_WEB_SEARCH_RESULT_COUNT = 10;

// Default per-page UTF-8 byte cap for `fetchPage` when `maxBytes` is omitted.
// Applied uniformly across backends to keep model-visible page output bounded
// regardless of upstream page size.
export const DEFAULT_FETCH_PAGE_MAX_BYTES = 10_240;

export interface WebSearchBackendRequest extends SearchFilters {
  readonly query: string;
  // Omission uses the backend's default result count. Backends may approximate
  // recency while retaining an explicit date range when available.
  readonly maxResults?: number;
  readonly recencyDays?: number;
  readonly signal?: AbortSignal;
}

export interface WebSearchBackendFailure {
  readonly errorCode: WebSearchBackendErrorCode;
  readonly message?: string;
  readonly upstreamStatus?: number;
}

export type WebSearchBackendErrorResult = { readonly type: 'error' } & WebSearchBackendFailure;

export type WebSearchBackendResult =
  | { readonly type: 'ok'; readonly results: readonly SearchHit[] }
  | WebSearchBackendErrorResult;

export type WebSearchImageBackendResult =
  | { readonly type: 'ok'; readonly images: readonly SearchImage[] }
  | WebSearchBackendErrorResult;

export interface WebSearchPreviewResult {
  title: string;
  url: string;
  pageAge?: string;
  previewText: string;
}

export interface WebSearchFetchPageRequest {
  urls: string[];
  readonly access?: SearchFilters['access'];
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
      // Known for single-URL requests. A batch service may only report final URLs.
      requestedUrl?: string;
      title?: string;
      content: string;
      truncated: boolean;
      fullContentBytes: number;
    }>;
    failures: Array<{ url: string } & WebSearchBackendFailure>;
  }
  | WebSearchBackendErrorResult;

export interface WebSearchBackend {
  // Searches must honor the requested access mode. Retrieving whole pages
  // without a live fallback requires explicit support from the backend.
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
