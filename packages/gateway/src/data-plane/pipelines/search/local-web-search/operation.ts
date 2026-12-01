import {
  localWebSearchSpace,
  type LocalWebSearchOptions,
  type LocalWebSearchRequestFacts,
  type LocalWebSearchResponseFacts,
  type LocalWebSearchServices,
  type WebSearchAborted,
  type WebSearchRequest,
  type WebSearchResult,
} from './lib/facts.ts';
import { executeLocalWebSearch } from './stages/execute.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required, type Entry } from '@floway-dev/pipeline';

export type {
  LocalWebSearchOptions,
  LocalWebSearchRequestFacts,
  LocalWebSearchResponseFacts,
  LocalWebSearchServices,
  WebSearchAborted,
  WebSearchRequest,
  WebSearchResult,
};

const { compose } = localWebSearchSpace;

export const createLocalWebSearchOperation = (): Entry<
  LocalWebSearchRequestFacts,
  LocalWebSearchResponseFacts,
  LocalWebSearchServices
> => asEntry(compose('localWebSearch.operation', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    'serve.startedAt': required<number>(),
    webSearch: required<WebSearchRequest>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    webSearch: required<WebSearchResult>(),
  },
  stages: [],
  ending: executeLocalWebSearch,
}));
