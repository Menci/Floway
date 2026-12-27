import type { SearchError } from './error.ts';
import type { SearchOperation } from './request.ts';

export interface SearchTextBlock {
  readonly type: 'text';
  readonly text: string;
}

interface SearchDestination {
  // Only set for a redirect link. null means the provider didn't identify the destination.
  readonly destinationHost?: string | null;
}

export interface SearchHit extends SearchDestination {
  readonly url: string;
  readonly title: string;
  readonly content: readonly SearchTextBlock[];
  readonly snippet?: string;
  readonly publishedAt?: string;
  readonly updatedAt?: string;
  readonly crawledAt?: string;
  readonly score?: number;
}

// For consumers with only one timestamp. Keep the distinct facts on the hit.
export const searchHitDate = (hit: SearchHit): string | undefined =>
  hit.publishedAt ?? hit.updatedAt ?? hit.crawledAt;

export interface SearchImage extends SearchDestination {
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

export interface SearchFindResult extends Omit<SearchPage, 'content' | 'title'> {
  readonly matches: readonly SearchMatch[];
  readonly searchedBytes: number;
}

export type SearchSuccess =
  | { readonly kind: 'search'; readonly hits: readonly SearchHit[] }
  | { readonly kind: 'image-search'; readonly images: readonly SearchImage[] }
  | { readonly kind: 'open'; readonly page: SearchPage }
  | { readonly kind: 'find'; readonly result: SearchFindResult };

// A successful empty collection differs from an operation skipped before I/O.
// A failed page batch must remain distinguishable from individual URL failures.
export type SearchOutcome<Op extends SearchOperation = SearchOperation> = { readonly operationId: number } & (
  | { readonly status: 'ok'; readonly value: Extract<SearchSuccess, { kind: Op['kind'] }> }
  | { readonly status: 'skipped'; readonly reason: 'empty-domain-intersection' | 'blocked-url' }
  | { readonly status: 'failed'; readonly scope: 'configuration' | 'batch' | 'operation'; readonly error: SearchError }
);

export interface SearchResultIR<Op extends SearchOperation = SearchOperation> {
  readonly outcomes: readonly SearchOutcome<Op>[];
}
