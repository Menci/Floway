// These codes also form the public search connection-test contract.
// Tool-specific limits and protocol diagnostics belong to the caller.
export type WebSearchBackendErrorCode =
  | 'invalid_tool_input'
  | 'query_too_long'
  | 'request_too_large'
  | 'too_many_requests'
  | 'unavailable';

export interface SearchError {
  readonly code: WebSearchBackendErrorCode | 'missing-page';
  readonly message?: string;
  readonly upstreamStatus?: number;
}
