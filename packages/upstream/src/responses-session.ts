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

// Caller-scoped persistence contract for upstream OpenAI Responses prefix
// chaining (`previous_response_id`). Hosts bind caller isolation (such as a
// gateway API key) when constructing `UpstreamServices`, keeping upstream
// packages decoupled from auth and storage implementations.
export interface UpstreamResponsesSessionStore {
  lookupLongestPrefix(
    upstreamId: string,
    candidateHashesDesc: readonly string[],
    nowMs: number,
  ): Promise<UpstreamResponsesSessionMatch | null>;
  upsert(record: UpstreamResponsesSessionRecord, expectedUpstreamVersion: number): Promise<void>;
  deleteAncestors(upstreamId: string, prefixHash: string): Promise<number>;
}
