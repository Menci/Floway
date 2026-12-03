import { localWebSearchFetchPageFacts } from './lib/facts.ts';
import { executeLocalWebSearchFetchPageStage } from './stages/execute.ts';
import type { LocalWebSearchFetchPageEntry } from '../../common/facts.ts';
import type {
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../common/lib/web-search-types.ts';
import { asEntry, required } from '@floway-dev/pipeline';

export const localWebSearchFetchPageEntry: LocalWebSearchFetchPageEntry = asEntry(
  localWebSearchFetchPageFacts.compose('search:local-web-search-fetch-page:operation', {
    entry: {
      request: required<Omit<WebSearchFetchPageRequest, 'signal'>>(),
    },
    exit: {
      result: required<WebSearchFetchPageResult>(),
    },
    stages: [],
    ending: executeLocalWebSearchFetchPageStage,
  }),
);
