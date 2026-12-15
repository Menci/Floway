import type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';
import type { AnthropicMessagesWebSearchErrorCode } from '@floway-dev/protocols/anthropic-messages';

export type { WebSearchConfig, WebSearchBackendName } from '@floway-dev/gateway-contracts';

export const DEFAULT_WEB_SEARCH_RESULT_COUNT = 10;

// Hard cap (UTF-8 bytes) on a single page returned by `fetchPage`. The shim's
// downstream function_call_output strings carry this content, so the cap keeps
// model-visible tool output bounded regardless of upstream page size. Same cap
// for every provider so the shim's truncation handling is provider-agnostic.
export const MAX_FETCH_PAGE_BYTES = 10_240;

export type WebSearchBackendErrorCode = Exclude<AnthropicMessagesWebSearchErrorCode, 'max_uses_exceeded'>;

export interface WebSearchBackendRequest {
  query: string;
  allowedDomains?: string[] | undefined;
  blockedDomains?: string[] | undefined;
  userLocation?: {
    city?: string | undefined;
    region?: string | undefined;
    country?: string | undefined;
    timezone?: string | undefined;
    coordinates?: {
      latitude: number;
      longitude: number;
    } | undefined;
  } | undefined;
  // BCP-47 language tag (e.g. 'en', 'en-US', 'zh-Hans') for localizing search
  // results. Backends map to their native language format or omit when unsupported.
  language?: string | undefined;
  // When undefined, the provider applies its own default count. The OpenAI Responses
  // shim populates this from the client tool's `search_context_size` field.
  maxResults?: number | undefined;
  // OpenAI Codex `SearchQuery.recency`: only results published or updated
  // within this many days are relevant. Providers without a native date
  // filter treat this as a ranking hint.
  recencyDays?: number | undefined;
  // Inclusive RFC 3339 / ISO 8601 date-time boundaries. Take precedence over
  // `recencyDays` when provided; backends without native date-range support
  // degrade by omitting them.
  publishedAfter?: string | undefined;
  publishedBefore?: string | undefined;
  // Controls whether text web results, image results, or both are returned.
  // Defaults to `{ web: true }` when omitted.
  searchTypes?: {
    web?: boolean | undefined;
    images?: boolean | undefined;
  } | undefined;
  // Aborted when the downstream client disconnects. Providers MUST
  // pass this through to the underlying HTTP fetch so a cancelled
  // request stops generating upstream load instead of running to
  // completion.
  signal?: AbortSignal | undefined;
}

export interface WebSearchImageResult {
  imageUrl: string;
  sourceUrl?: string;
  title?: string;
  domain?: string;
  description?: string;
}

export type WebSearchBackendResult =
  | {
    type: 'ok';
    results: Array<{
      source: string;
      title: string;
      pageAge?: string;
      content: Array<{ type: 'text'; text: string }>;
    }>;
    images?: WebSearchImageResult[];
  }
  | {
    type: 'error';
    errorCode: WebSearchBackendErrorCode;
    message?: string;
  };

export interface WebSearchPreviewResult {
  title: string;
  url: string;
  pageAge?: string;
  previewText: string;
}

export interface WebSearchFetchPageRequest {
  urls: string[];
  // Per-page UTF-8 byte cap applied to fetched content. Defaults to
  // `MAX_FETCH_PAGE_BYTES` (10 KiB) when omitted.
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
      title?: string;
      content: string;
      truncated: boolean;
      fullContentBytes: number;
    }>;
    failures: Array<{
      url: string;
      errorCode: WebSearchBackendErrorCode;
      message?: string;
    }>;
  }
  | {
    type: 'error';
    errorCode: WebSearchBackendErrorCode;
    message?: string;
  };

export interface WebSearchBackend {
  search(request: WebSearchBackendRequest): Promise<WebSearchBackendResult>;
  fetchPage(request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult>;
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
