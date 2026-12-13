import type {
  ResponsesUpstreamLinksRepo,
  StoredResponsesUpstreamLink,
} from './types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface ResponsesUpstreamLinkRow {
  api_key_id: string;
  downstream_response_id: string;
  upstream_id: string;
  upstream_session_key: string;
  upstream_model_id: string;
  upstream_response_id: string;
  parent_downstream_response_id: string | null;
  expires_at: number;
  created_at: number;
}

const MAX_ANCESTOR_DELETE_DEPTH = 1000;

const EFFECTIVE_RESPONSES_RETENTION_SQL = `COALESCE(
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'global' AND scope_id = 'global'),
  0
)`;

const requireChanges = (
  result: { readonly meta: { readonly changes?: number } } | undefined,
  label: string,
): number => {
  if (result?.meta.changes === undefined) throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  return result.meta.changes;
};

const toStoredLink = (row: ResponsesUpstreamLinkRow): StoredResponsesUpstreamLink => ({
  apiKeyId: row.api_key_id,
  downstreamResponseId: row.downstream_response_id,
  upstreamId: row.upstream_id,
  upstreamSessionKey: row.upstream_session_key,
  upstreamModelId: row.upstream_model_id,
  upstreamResponseId: row.upstream_response_id,
  parentDownstreamResponseId: row.parent_downstream_response_id,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
});

export class SqlResponsesUpstreamLinksRepo implements ResponsesUpstreamLinksRepo {
  constructor(private readonly db: SqlDatabase) {}

  async lookup(
    apiKeyId: string,
    downstreamResponseId: string,
    nowMs: number,
  ): Promise<StoredResponsesUpstreamLink | null> {
    const row = await this.db
      .prepare(
        `SELECT
           api_key_id,
           downstream_response_id,
           upstream_id,
           upstream_session_key,
           upstream_model_id,
           upstream_response_id,
           parent_downstream_response_id,
           expires_at,
           created_at
         FROM responses_upstream_links
         WHERE api_key_id = ?
           AND downstream_response_id = ?
           AND expires_at > ?`,
      )
      .bind(apiKeyId, downstreamResponseId, nowMs)
      .first<ResponsesUpstreamLinkRow>();
    return row === null ? null : toStoredLink(row);
  }

  async upsert(record: StoredResponsesUpstreamLink): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO responses_upstream_links (
           api_key_id,
           downstream_response_id,
           upstream_id,
           upstream_session_key,
           upstream_model_id,
           upstream_response_id,
           parent_downstream_response_id,
           expires_at,
           created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (api_key_id, downstream_response_id) DO UPDATE SET
           upstream_id = excluded.upstream_id,
           upstream_session_key = excluded.upstream_session_key,
           upstream_model_id = excluded.upstream_model_id,
           upstream_response_id = excluded.upstream_response_id,
           parent_downstream_response_id = excluded.parent_downstream_response_id,
           expires_at = excluded.expires_at,
           created_at = excluded.created_at
         WHERE excluded.expires_at >= responses_upstream_links.expires_at`,
      )
      .bind(
        record.apiKeyId,
        record.downstreamResponseId,
        record.upstreamId,
        record.upstreamSessionKey,
        record.upstreamModelId,
        record.upstreamResponseId,
        record.parentDownstreamResponseId,
        record.expiresAt,
        record.createdAt,
      )
      .run();
  }

  async delete(apiKeyId: string, downstreamResponseId: string): Promise<boolean> {
    const result = await this.db
      .prepare(
        `DELETE FROM responses_upstream_links
         WHERE api_key_id = ? AND downstream_response_id = ?`,
      )
      .bind(apiKeyId, downstreamResponseId)
      .run();
    return requireChanges(result, `responsesUpstreamLinks.delete(${apiKeyId}, ${downstreamResponseId})`) > 0;
  }

  async deleteAncestors(apiKeyId: string, downstreamResponseId: string): Promise<readonly string[]> {
    const result = await this.db
      .prepare(
        `WITH RECURSIVE ancestors(
           downstream_response_id,
           upstream_id,
           upstream_response_id,
           parent_downstream_response_id,
           depth
         ) AS (
           SELECT
             downstream_response_id,
             upstream_id,
             upstream_response_id,
             parent_downstream_response_id,
             0
           FROM responses_upstream_links
           WHERE api_key_id = ?
             AND downstream_response_id = ?
           UNION ALL
           SELECT
             l.downstream_response_id,
             l.upstream_id,
             l.upstream_response_id,
             l.parent_downstream_response_id,
             a.depth + 1
           FROM ancestors AS a
           JOIN responses_upstream_links AS l
             ON l.api_key_id = ?
            AND l.downstream_response_id = a.parent_downstream_response_id
            AND l.upstream_id = a.upstream_id
           WHERE a.depth < ?
         )
         DELETE FROM responses_upstream_links
         WHERE api_key_id = ?
           AND downstream_response_id IN (SELECT downstream_response_id FROM ancestors)
         RETURNING upstream_response_id`,
      )
      .bind(
        apiKeyId,
        downstreamResponseId,
        apiKeyId,
        MAX_ANCESTOR_DELETE_DEPTH,
        apiKeyId,
      )
      .all<{ upstream_response_id: string }>();
    return result.results.map(row => row.upstream_response_id);
  }

  async deleteExpiredBatch(nowMs: number, limit: number): Promise<number> {
    const result = await this.db
      .prepare(
        `DELETE FROM responses_upstream_links
         WHERE (api_key_id, downstream_response_id) IN (
           SELECT api_key_id, downstream_response_id
           FROM responses_upstream_links
           WHERE expires_at <= ?
           ORDER BY expires_at ASC
           LIMIT ?
         )`,
      )
      .bind(nowMs, limit)
      .run();
    return requireChanges(result, 'responsesUpstreamLinks.deleteExpiredBatch');
  }

  async deleteExpiredBatchForKey(apiKeyId: string, nowMs: number, limit: number): Promise<number> {
    const active = await this.db
      .prepare(
        `DELETE FROM responses_upstream_links
         WHERE (api_key_id, downstream_response_id) IN (
           SELECT stored.api_key_id, stored.downstream_response_id
           FROM api_keys
           CROSS JOIN responses_upstream_links AS stored
           WHERE api_keys.id = ?
             AND api_keys.deleted_at IS NULL
             AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             AND stored.api_key_id = api_keys.id
             AND stored.expires_at <= ?
           ORDER BY stored.expires_at ASC, stored.downstream_response_id ASC
           LIMIT ?
         )
         RETURNING downstream_response_id`,
      )
      .bind(apiKeyId, nowMs, limit)
      .all<{ downstream_response_id: string }>();
    const activeDeleted = active.results.length;
    if (activeDeleted >= limit) return activeDeleted;
    const inactive = await this.db
      .prepare(
        `DELETE FROM responses_upstream_links
         WHERE (api_key_id, downstream_response_id) IN (
           SELECT stored.api_key_id, stored.downstream_response_id
           FROM responses_upstream_links AS stored
           WHERE stored.api_key_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM api_keys
               WHERE api_keys.id = stored.api_key_id
                 AND api_keys.deleted_at IS NULL
                 AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             )
           ORDER BY stored.expires_at ASC, stored.downstream_response_id ASC
           LIMIT ?
         )
         RETURNING downstream_response_id`,
      )
      .bind(apiKeyId, limit - activeDeleted)
      .all<{ downstream_response_id: string }>();
    return activeDeleted + inactive.results.length;
  }

  async findOldestExpiresAt(apiKeyId: string): Promise<number | null> {
    const row = await this.db
      .prepare(
        `SELECT expires_at FROM responses_upstream_links
         WHERE api_key_id = ?
         ORDER BY expires_at ASC
         LIMIT 1`,
      )
      .bind(apiKeyId)
      .first<{ expires_at: number }>();
    return row?.expires_at ?? null;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM responses_upstream_links').run();
  }
}
