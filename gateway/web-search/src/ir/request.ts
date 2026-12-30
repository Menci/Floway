export type QueryOperation =
  | {
    readonly kind: 'search';
    readonly id: number;
    readonly query: string;
    readonly domains?: readonly string[];
    readonly recencyDays?: number;
  }
  | { readonly kind: 'image-search'; readonly id: number; readonly query: string };

export type PageOperation =
  | { readonly kind: 'open'; readonly id: number; readonly url: string }
  | { readonly kind: 'find'; readonly id: number; readonly url: string; readonly pattern: string };

// IDs are local to a single execution and survive batching, URL reuse and
// reordered backend responses. Tool call IDs belong to the calling protocol.
export type SearchOperation = QueryOperation | PageOperation;

interface SearchLocation {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly timezone?: string;
  readonly coordinates?: { readonly latitude: number; readonly longitude: number };
}

export interface SearchFilters {
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
  readonly userLocation?: SearchLocation;
  readonly language?: string;
  // Inclusive date-time boundaries take precedence over relative recency.
  readonly publishedAfter?: string;
  readonly publishedBefore?: string;
  // Prohibits live crawling even when an index lookup misses.
  readonly indexOnly?: boolean;
}

interface SearchLimits {
  readonly maxResults?: number;
  readonly maxPageBytes?: number;
}

export interface SearchRequestIR<Op extends SearchOperation = SearchOperation> {
  readonly operations: readonly Op[];
  readonly filters?: SearchFilters;
  readonly limits?: SearchLimits;
}
