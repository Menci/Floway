export type { SearchSession } from './execution/session.ts';
export type { SearchError } from './ir/error.ts';
export type { SearchFilters, SearchLocation, SearchLimits, SearchRequestIR, SearchOperation } from './ir/request.ts';
export {
  searchHitDate,
  type SearchFindResult,
  type SearchHit,
  type SearchImage,
  type SearchMatch,
  type SearchOutcome,
  type SearchPage,
  type SearchResultIR,
} from './ir/result.ts';
export { testWebSearchConfigConnection } from './backend.ts';
export {
  loadWebSearchConfig,
  parseWebSearchConfigDefault,
  parseWebSearchConfigStrict,
  saveWebSearchConfig,
} from './config.ts';
export { extractUrlHostname, normalizeDomainEntry } from './domain-normalize.ts';
export {
  createLocalWebSearchService,
  type LocalWebSearchService,
} from './service.ts';
export { truncatePreservingCodePoints } from './text.ts';
export type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchConfig,
  WebSearchImageBackendResult,
} from './types.ts';
