export { resolveDomains } from './execution/filters.ts';
export type { SearchSession } from './execution/session.ts';
export type { SearchFilters, SearchOperation, SearchRequestIR } from './ir/request.ts';
export type {
  SearchHit,
  SearchImage,
  SearchMatch,
  SearchOutcome,
  SearchResultIR,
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
export type { WebSearchConfig } from './types.ts';
