import type {
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { defineFacts } from '@floway-dev/pipeline';

export interface LocalWebSearchFetchPageRequestFacts {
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
