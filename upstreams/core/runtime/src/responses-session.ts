import type { PolyHashKey } from '@floway-dev/poly-hash';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream-shared';

export interface OpenAIResponsesSessionPolicy {
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot, model: UpstreamModel) => number;
  readonly resolveScopeKey: (upstream: UpstreamSnapshot) => string;
}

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

export type OpenAIResponsesUpstreamSessionMode =
  | { readonly kind: 'direct'; readonly previousResponseId: string }
  | { readonly kind: 'no-write' };

export interface OpenAIResponsesUpstreamLinkTarget {
  readonly upstreamId: string;
  readonly upstreamSessionKey: string;
  readonly upstreamModelId: string;
  readonly retentionSeconds: number;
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
}
