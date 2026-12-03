import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../common/lib/web-search-types.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { defineFacts } from '@floway-dev/pipeline';

export interface LocalWebSearchQueryRequestFacts {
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
