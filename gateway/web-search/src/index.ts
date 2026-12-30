export { validateWebSearchQuery } from './backends/shared.ts';
export { createSearchUrlFilter } from './execution/filters.ts';
export { comparablePageUrl } from './execution/pages.ts';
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
export type { WebSearchConfig } from './types.ts';
