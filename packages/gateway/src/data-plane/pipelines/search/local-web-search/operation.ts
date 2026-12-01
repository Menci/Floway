import { localWebSearchFetchPageFacts, localWebSearchQueryFacts } from './lib/facts.ts';
import { executeLocalWebSearchFetchPageStage } from './stages/execute-fetch-page.ts';
import { executeLocalWebSearchQueryStage } from './stages/execute-query.ts';
import type {
  GatewayAuth,
  LocalWebSearchFetchPageEntry,
  LocalWebSearchQueryEntry,
} from '../../common/facts.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../common/lib/web-search-types.ts';
import { asEntry, required } from '@floway-dev/pipeline';

export const localWebSearchQueryEntry: LocalWebSearchQueryEntry = asEntry(
  localWebSearchQueryFacts.compose('local-web-search:query', {
    entry: {
      auth: required<GatewayAuth>(),
      backend: required<WebSearchBackend>(),
      backendName: required<WebSearchBackendName>(),
      request: required<Omit<WebSearchBackendRequest, 'signal'>>(),
    },
    exit: {
      result: required<WebSearchBackendResult>(),
    },
    stages: [],
    ending: executeLocalWebSearchQueryStage,
  }),
);

export const localWebSearchFetchPageEntry: LocalWebSearchFetchPageEntry = asEntry(
  localWebSearchFetchPageFacts.compose('local-web-search:fetch-page', {
    entry: {
      auth: required<GatewayAuth>(),
      backend: required<WebSearchBackend>(),
      backendName: required<WebSearchBackendName>(),
      request: required<Omit<WebSearchFetchPageRequest, 'signal'>>(),
    },
    exit: {
      result: required<WebSearchFetchPageResult>(),
    },
    stages: [],
    ending: executeLocalWebSearchFetchPageStage,
  }),
);
