import type { WebSearchBackendName, WebSearchConfig } from '../../../../shared/web-search-backends.ts';
import type { AnthropicMessagesWebSearchErrorCode } from '@floway-dev/protocols/anthropic-messages';

export type { WebSearchBackendName, WebSearchConfig } from '../../../../shared/web-search-backends.ts';

export const DEFAULT_WEB_SEARCH_RESULT_COUNT = 10;

// Hard cap (UTF-8 bytes) on a single page returned by `fetchPage`. The
// downstream function_call_output strings carry this content, so the cap keeps
// model-visible tool output bounded regardless of upstream page size.
export const MAX_FETCH_PAGE_BYTES = 10_240;

export type WebSearchBackendErrorCode = Exclude<AnthropicMessagesWebSearchErrorCode, 'max_uses_exceeded'>;

export interface WebSearchBackendRequest {
  readonly query: string;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly blockedDomains?: readonly string[] | undefined;
  readonly userLocation?: {
    readonly city?: string | undefined;
    readonly region?: string | undefined;
    readonly country?: string | undefined;
    readonly timezone?: string | undefined;
  } | undefined;
  readonly maxResults?: number | undefined;
  readonly recencyDays?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type WebSearchBackendResult =
  | {
    readonly type: 'ok';
    readonly results: readonly {
      readonly source: string;
      readonly title: string;
      readonly pageAge?: string;
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    }[];
  }
  | {
    readonly type: 'error';
    readonly errorCode: WebSearchBackendErrorCode;
    readonly message?: string;
  };

export interface WebSearchPreviewResult {
  readonly title: string;
  readonly url: string;
  readonly pageAge?: string;
  readonly previewText: string;
}

export interface WebSearchFetchPageRequest {
  readonly urls: readonly string[];
  readonly signal?: AbortSignal | undefined;
}

export type WebSearchFetchPageResult =
  | {
    readonly type: 'ok';
    readonly pages: readonly {
      readonly url: string;
      readonly title?: string;
      readonly content: string;
      readonly truncated: boolean;
      readonly fullContentBytes: number;
    }[];
    readonly failures: readonly {
      readonly url: string;
      readonly errorCode: WebSearchBackendErrorCode;
      readonly message?: string;
    }[];
  }
  | {
    readonly type: 'error';
    readonly errorCode: WebSearchBackendErrorCode;
    readonly message?: string;
  };

export interface WebSearchBackend {
  search(request: WebSearchBackendRequest): Promise<WebSearchBackendResult>;
  fetchPage(request: WebSearchFetchPageRequest): Promise<WebSearchFetchPageResult>;
}

export type ConfiguredWebSearchBackend =
  | { readonly type: 'disabled' }
  | { readonly type: 'missing-credential'; readonly backend: WebSearchBackendName }
  | {
    readonly type: 'enabled';
    readonly backend: WebSearchBackendName;
    readonly impl: WebSearchBackend;
  };

export type WebSearchConfigConnectionTestResult =
  | {
    readonly ok: true;
    readonly backend: WebSearchConfig['backend'];
    readonly query: string;
    readonly results: readonly WebSearchPreviewResult[];
  }
  | {
    readonly ok: false;
    readonly backend: WebSearchConfig['backend'];
    readonly query: string;
    readonly error: { readonly code: string; readonly message: string };
  };
