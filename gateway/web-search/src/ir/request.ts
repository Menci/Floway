// IDs are local to a single execution and survive batching, URL reuse and
// reordered backend responses. Tool call IDs belong to the calling protocol.
export type SearchOperation =
  | {
    readonly kind: 'search';
    readonly id: number;
    readonly query: string;
    readonly domains?: readonly string[];
    readonly recencyDays?: number;
  }
  | { readonly kind: 'image-search'; readonly id: number; readonly query: string }
  | { readonly kind: 'open'; readonly id: number; readonly url: string }
  | { readonly kind: 'find'; readonly id: number; readonly url: string; readonly pattern: string };

export interface SearchLocation {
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
  // Retain the caller's access mode, including future values beyond cached, indexed and live.
  readonly access?: string;
}

export interface SearchLimits {
  readonly maxResults?: number;
  readonly maxPageBytes?: number;
}

// Both modes prohibit a live crawl, even when an index lookup misses.
export const isIndexOnly = (access: SearchFilters['access']): boolean =>
  access === 'cached' || access === 'indexed';

export interface SearchRequestIR<Op extends SearchOperation = SearchOperation> {
  readonly operations: readonly Op[];
  readonly filters?: SearchFilters;
  readonly limits?: SearchLimits;
}
