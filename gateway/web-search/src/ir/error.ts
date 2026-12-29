// These codes also form the public search connection-test contract.
// Tool-specific limits and protocol diagnostics belong to the caller.
export type SearchBackendErrorCode =
  | 'invalid_tool_input'
  | 'query_too_long'
  | 'request_too_large'
  | 'too_many_requests'
  | 'unavailable';

export interface SearchError<Code extends string = SearchBackendErrorCode | 'missing_page'> {
  readonly code: Code;
  readonly message?: string;
}
