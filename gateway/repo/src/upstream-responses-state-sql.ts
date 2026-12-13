import type {
  StoredUpstreamResponsesState,
  UpstreamResponsesStateMatch,
  UpstreamResponsesStateRepo,
} from './types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface UpstreamResponsesStateLookupRow {
  prefix_hash: string;
  response_id: string;
  expires_at: number;
}

// Guard the recursive ancestor walk against corrupted cycles while remaining
// well above any realistic conversation turn count between compactions.
const MAX_ANCESTOR_DELETE_DEPTH = 1000;

const requireChanges = (
  result: { readonly meta: { readonly changes?: number } } | undefined,
  label: string,
): number => {
  if (result?.meta.changes === undefined) throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  return result.meta.changes;
};

export class SqlUpstreamResponsesStateRepo implements UpstreamResponsesStateRepo {
  constructor(private readonly db: SqlDatabase) {}

  async lookupLongestPrefix(
    upstreamId: string,
    apiKeyId: string,
    candidateHashesDesc: readonly string[],
    nowMs: number,
  ): Promise<UpstreamResponsesStateMatch | null> {
    if (candidateHashesDesc.length === 0) return null;
    // `CROSS JOIN` fixes `json_each` as the outer loop in candidate order
    // (longest to shortest), so SQLite performs primary-key probes and stops
    // at the first unexpired hit via `LIMIT 1` without a sort.
    const row = await this.db
      .prepare(
        `SELECT s.prefix_hash, s.response_id, s.expires_at
         FROM json_each(?) AS c
         CROSS JOIN upstream_responses_state AS s
         WHERE s.upstream_id = ?
           AND s.api_key_id = ?
           AND s.prefix_hash = c.value
           AND s.expires_at > ?
         LIMIT 1`,
      )
      .bind(JSON.stringify(candidateHashesDesc), upstreamId, apiKeyId, nowMs)
      .first<UpstreamResponsesStateLookupRow>();
    if (row === null) return null;
    return {
      prefixHash: row.prefix_hash,
      responseId: row.response_id,
      expiresAt: row.expires_at,
    };
  }

  async upsert(record: StoredUpstreamResponsesState): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO upstream_responses_state (
           upstream_id, api_key_id, prefix_hash, response_id, parent_prefix_hash, expires_at
         )
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (upstream_id, api_key_id, prefix_hash) DO UPDATE SET
           response_id = excluded.response_id,
           parent_prefix_hash = excluded.parent_prefix_hash,
           expires_at = excluded.expires_at
         WHERE excluded.expires_at >= upstream_responses_state.expires_at`,
      )
      .bind(
        record.upstreamId,
        record.apiKeyId,
        record.prefixHash,
        record.responseId,
        record.parentPrefixHash,
        record.expiresAt,
      )
      .run();
  }

  async deleteAncestors(upstreamId: string, apiKeyId: string, prefixHash: string): Promise<number> {
    const result = await this.db
      .prepare(
        `WITH RECURSIVE ancestors(prefix_hash, parent_prefix_hash, depth) AS (
           SELECT prefix_hash, parent_prefix_hash, 0
           FROM upstream_responses_state
           WHERE upstream_id = ?
             AND api_key_id = ?
             AND prefix_hash = ?
           UNION ALL
           SELECT s.prefix_hash, s.parent_prefix_hash, a.depth + 1
           FROM ancestors AS a
           JOIN upstream_responses_state AS s
             ON s.upstream_id = ?
            AND s.api_key_id = ?
            AND s.prefix_hash = a.parent_prefix_hash
           WHERE a.depth < ?
         )
         DELETE FROM upstream_responses_state
         WHERE upstream_id = ?
           AND api_key_id = ?
           AND prefix_hash IN (SELECT prefix_hash FROM ancestors)`,
      )
      .bind(
        upstreamId,
        apiKeyId,
        prefixHash,
        upstreamId,
        apiKeyId,
        MAX_ANCESTOR_DELETE_DEPTH,
        upstreamId,
        apiKeyId,
      )
      .run();
    return requireChanges(result, `upstreamResponsesState.deleteAncestors(${upstreamId}, ${apiKeyId})`);
  }

  async deleteAncestorsByResponseIds(
    upstreamId: string,
    apiKeyId: string,
    responseIds: readonly string[],
  ): Promise<number> {
    const unique = [...new Set(responseIds)];
    if (unique.length === 0) return 0;
    const result = await this.db
      .prepare(
        `WITH RECURSIVE ancestors(prefix_hash, parent_prefix_hash, depth) AS (
           SELECT prefix_hash, parent_prefix_hash, 0
           FROM upstream_responses_state
           WHERE upstream_id = ?
             AND api_key_id = ?
             AND response_id IN (SELECT value FROM json_each(?))
           UNION ALL
           SELECT s.prefix_hash, s.parent_prefix_hash, a.depth + 1
           FROM ancestors AS a
           JOIN upstream_responses_state AS s
             ON s.upstream_id = ?
            AND s.api_key_id = ?
            AND s.prefix_hash = a.parent_prefix_hash
           WHERE a.depth < ?
         )
         DELETE FROM upstream_responses_state
         WHERE upstream_id = ?
           AND api_key_id = ?
           AND prefix_hash IN (SELECT prefix_hash FROM ancestors)`,
      )
      .bind(
        upstreamId,
        apiKeyId,
        JSON.stringify(unique),
        upstreamId,
        apiKeyId,
        MAX_ANCESTOR_DELETE_DEPTH,
        upstreamId,
        apiKeyId,
      )
      .run();
    return requireChanges(result, `upstreamResponsesState.deleteAncestorsByResponseIds(${upstreamId}, ${apiKeyId})`);
  }

  async deleteExpiredBatch(nowMs: number, limit: number): Promise<number> {
    const result = await this.db
      .prepare(
        `DELETE FROM upstream_responses_state
         WHERE (upstream_id, api_key_id, prefix_hash) IN (
           SELECT upstream_id, api_key_id, prefix_hash
           FROM upstream_responses_state
           WHERE expires_at <= ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`,
      )
      .bind(nowMs, limit)
      .run();
    return requireChanges(result, 'upstreamResponsesState.deleteExpiredBatch');
  }
}
