export { searchHitDate, type SearchHit, type SearchImage } from './ir/result.ts';
export { testWebSearchConfigConnection } from './backend.ts';
export {
  loadWebSearchConfig,
  parseWebSearchConfigDefault,
  parseWebSearchConfigStrict,
  saveWebSearchConfig,
} from './config.ts';
export { extractUrlHostname, normalizeDomainEntry } from './domain-normalize.ts';
export {
  actionSearchQueries,
  assertLocalWebSearchSupport,
  CONTEXT_SIZE_TO_MAX_RESULTS,
  DEFAULT_SEARCH_CONTEXT_SIZE,
  executeOperationToIr,
  executeOperationToText,
  isSearchContextSize,
  isSearchResponseLength,
  maxResultsForContextSize,
  parseWebSearchOperations,
  renderWebSearchCallOutput,
  runBackendSearchMulti,
  schemaErrorIr,
  startBatchFetch,
  UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME,
  UnsupportedLocalWebSearchFeatureError,
  unsupportedLocalWebSearchFeatureIr,
  type ParsedWebSearchOperations,
  type SearchResponseLength,
  type WebSearchCallIR,
  type WebSearchExecutionSession,
  type WebSearchFilters,
  type WebSearchOperation,
} from './operations.ts';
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
