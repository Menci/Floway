import type { SearchBackendErrorCode, SearchError } from './error.ts';
import type { PageOperation, SearchOperation } from './request.ts';

export interface SearchTextBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface SearchHit {
  readonly url: string;
  readonly title: string;
  readonly content: readonly SearchTextBlock[];
  readonly pageAge?: string;
}

export interface SearchImage {
  readonly imageUrl: string;
  readonly sourceUrl?: string;
  readonly title?: string;
  readonly domain?: string;
  readonly description?: string;
}

export interface SearchPage {
  readonly requestedUrl: string;
  readonly returnedUrl: string;
  readonly title?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly fullContentBytes: number;
}

export interface SearchMatch {
  readonly before: string;
  readonly matched: string;
  readonly after: string;
}

type SearchSuccess =
  | { readonly kind: 'search'; readonly hits: readonly SearchHit[] }
  | { readonly kind: 'image-search'; readonly images: readonly SearchImage[] }
  | { readonly kind: 'open'; readonly page: SearchPage }
  | { readonly kind: 'find'; readonly matches: readonly SearchMatch[] };

// Batch fetch failures and missing URLs apply only to open and find.
export type SearchFailure<Op extends SearchOperation> = Op extends PageOperation
  ? { readonly status: 'failed'; readonly scope: 'configuration' | 'batch' | 'operation'; readonly error: SearchError }
  : { readonly status: 'failed'; readonly scope: 'configuration' | 'operation'; readonly error: SearchError<SearchBackendErrorCode> };

// A successful empty collection differs from an operation skipped before I/O.
export type SearchOutcome<Op extends SearchOperation = SearchOperation> = { readonly operationId: number } & (
  | { readonly status: 'ok'; readonly value: Extract<SearchSuccess, { kind: Op['kind'] }> }
  | { readonly status: 'skipped' }
  | SearchFailure<Op>
);

export interface SearchResultIR<Op extends SearchOperation = SearchOperation> {
  readonly outcomes: readonly SearchOutcome<Op>[];
}
