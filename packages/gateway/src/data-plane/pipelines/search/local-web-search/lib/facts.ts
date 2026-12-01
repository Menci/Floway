import type { GatewayAuth } from '../../../common/facts.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { defineFacts } from '@floway-dev/pipeline';

export interface LocalWebSearchQueryRequestFacts {
  readonly auth: GatewayAuth;
  readonly backend: WebSearchBackend;
  readonly backendName: WebSearchBackendName;
  readonly request: Omit<WebSearchBackendRequest, 'signal'>;
}

export interface LocalWebSearchQueryResponseFacts {
  readonly result: WebSearchBackendResult;
}

export const localWebSearchQueryFacts = defineFacts<
  LocalWebSearchQueryRequestFacts,
  LocalWebSearchQueryResponseFacts,
  GatewayServices
>();

export interface LocalWebSearchFetchPageRequestFacts {
  readonly auth: GatewayAuth;
  readonly backend: WebSearchBackend;
  readonly backendName: WebSearchBackendName;
  readonly request: Omit<WebSearchFetchPageRequest, 'signal'>;
}

export interface LocalWebSearchFetchPageResponseFacts {
  readonly result: WebSearchFetchPageResult;
}

export const localWebSearchFetchPageFacts = defineFacts<
  LocalWebSearchFetchPageRequestFacts,
  LocalWebSearchFetchPageResponseFacts,
  GatewayServices
>();
