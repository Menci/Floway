import { localWebSearchQueryFacts } from './lib/facts.ts';
import { executeLocalWebSearchQueryStage } from './stages/execute.ts';
import type { LocalWebSearchQueryEntry } from '../../common/facts.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../common/lib/web-search-types.ts';
import { asEntry, required } from '@floway-dev/pipeline';

export const localWebSearchQueryEntry: LocalWebSearchQueryEntry = asEntry(
  localWebSearchQueryFacts.compose('search:local-web-search-query:operation', {
    entry: {
      request: required<Omit<WebSearchBackendRequest, 'signal'>>(),
    },
    exit: {
      result: required<WebSearchBackendResult>(),
    },
    stages: [],
    ending: executeLocalWebSearchQueryStage,
  }),
);
