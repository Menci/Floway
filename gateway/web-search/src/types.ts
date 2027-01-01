import type { SearchBackendErrorCode, SearchError } from './ir/error.ts';
import type { SearchFilters } from './ir/request.ts';
import type { SearchHit, SearchImage } from './ir/result.ts';
import type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export const DEFAULT_WEB_SEARCH_RESULT_COUNT = 10;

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
  // Positive integer UTF-8 byte cap normalized by SearchSession.
  readonly maxBytes: number;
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

export interface WebSearchBackend {
  // Set false to reject index-only queries before dispatch. Otherwise search
  // and searchImages must honor request.indexOnly.
  readonly supportsIndexOnly?: boolean;
  // Set false when page redirects cannot be checked against domain filters.
  readonly reportsFinalUrl?: boolean;
  search(request: WebSearchBackendRequest): Promise<WebSearchBackendResult>;
  searchImages(request: WebSearchBackendRequest): Promise<WebSearchImageBackendResult>;
  fetchPage(request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult>;
  // Whole-page retrieval without a live fallback requires explicit support.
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
