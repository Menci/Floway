import type {
  SearchResponseLength,
  WebSearchCallIR,
  WebSearchFilters,
  WebSearchOperation,
} from '../../../../../tools/web-search/operations.ts';
import type { WebSearchBackendRequest, WebSearchBackendResult } from '../../../../../tools/web-search/types.ts';
import type { GatewayServices } from '../../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { defineFacts } from '@floway-dev/pipeline';

export interface LocalWebSearchOptions {
  readonly filters: WebSearchFilters;
  readonly includeSearchActionSources: boolean;
  readonly responseLength?: SearchResponseLength;
}

export type WebSearchRequest =
  | { readonly kind: 'provider'; readonly query: Omit<WebSearchBackendRequest, 'signal'> }
  | (LocalWebSearchOptions & {
    readonly kind: 'operations';
    readonly operations:
      | { readonly kind: 'single'; readonly operation: WebSearchOperation }
      | { readonly kind: 'multi-search'; readonly searches: readonly Extract<WebSearchOperation, { kind: 'search' }>[] };
  });

export interface WebSearchAborted {
  readonly kind: 'abort';
  readonly cause: unknown;
}

export type WebSearchResult =
  | WebSearchAborted
  | { readonly kind: 'provider'; readonly result: WebSearchBackendResult }
  | { readonly kind: 'operations'; readonly result: WebSearchCallIR };

export interface LocalWebSearchRequestFacts {
  'http.headers': HttpHeaders;
  'serve.startedAt': number;
  webSearch: WebSearchRequest;
}

export interface LocalWebSearchResponseFacts {
  http: HttpResponseFact | null;
  webSearch: WebSearchResult;
}

export type LocalWebSearchServices = Pick<GatewayServices, 'localWebSearch'>;

export const localWebSearchSpace = defineFacts<
  LocalWebSearchRequestFacts,
  LocalWebSearchResponseFacts,
  LocalWebSearchServices
>();
