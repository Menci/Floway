import type {
  ResponsesUpstreamLinksRepo,
  StoredResponsesUpstreamLink,
} from '../types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface ResponsesUpstreamLinkRow {
  api_key_id: string;
  downstream_response_id: string;
  upstream_id: string;
  upstream_session_key: string;
  upstream_model_id: string;
  upstream_response_id: string;
  expires_at: number;
  created_at: number;
}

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
           expires_at,
           created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (api_key_id, downstream_response_id) DO UPDATE SET
           upstream_id = excluded.upstream_id,
           upstream_session_key = excluded.upstream_session_key,
           upstream_model_id = excluded.upstream_model_id,
           upstream_response_id = excluded.upstream_response_id,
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

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM responses_upstream_links').run();
  }
}
