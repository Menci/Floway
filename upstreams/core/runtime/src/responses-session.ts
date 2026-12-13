import type { PolyHashKey } from '@floway-dev/poly-hash';

export interface UpstreamResponsesSessionMatch {
  readonly prefixHash: string;
  readonly responseId: string;
  readonly expiresAt: number;
}

export interface UpstreamResponsesSessionRecord {
  readonly upstreamId: string;
  readonly prefixHash: string;
  readonly responseId: string;
  readonly parentPrefixHash: string | null;
  readonly expiresAt: number;
}

export interface UpstreamResponsesCompletedLink {
  readonly upstreamId: string;
  readonly upstreamSessionKey: string;
  readonly upstreamModelId: string;
  readonly upstreamResponseId: string;
  readonly expiresAt: number;
}

// Caller-scoped persistence contract for upstream OpenAI Responses prefix
// chaining (`previous_response_id`). Hosts bind caller isolation (such as a
// gateway API key) and its `Poly130` prefix-hash key when constructing
// `UpstreamServices`, keeping upstream packages decoupled from auth and
// storage implementations.
export interface UpstreamResponsesSessionStore {
  readonly prefixHashKey: PolyHashKey;
  lookupLongestPrefix(
    upstreamId: string,
    candidateHashesDesc: readonly string[],
    nowMs: number,
  ): Promise<UpstreamResponsesSessionMatch | null>;
  upsert(record: UpstreamResponsesSessionRecord): Promise<void>;
  deleteAncestors(upstreamId: string, prefixHash: string): Promise<number>;
  deleteAncestorsByResponseIds?(upstreamId: string, responseIds: readonly string[]): Promise<number>;
  noteCompletedResponse?(link: UpstreamResponsesCompletedLink): void;
  isWriteSuppressedForUpstream?(upstreamId: string): boolean;
}
