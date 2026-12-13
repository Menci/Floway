import { requireChanges } from '../sql-batch.ts';
import type {
  OpenAIResponsesUpstreamLinksRepo,
  StoredOpenAIResponsesUpstreamLink,
} from '../types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface OpenAIResponsesUpstreamLinkRow {
  api_key_id: string;
  downstream_response_id: string;
  upstream_id: string;
  upstream_session_key: string;
  upstream_model_id: string;
  upstream_response_id: string;
  expires_at: number;
}

const toStoredLink = (row: OpenAIResponsesUpstreamLinkRow): StoredOpenAIResponsesUpstreamLink => ({
  apiKeyId: row.api_key_id,
  downstreamResponseId: row.downstream_response_id,
  upstreamId: row.upstream_id,
  upstreamSessionKey: row.upstream_session_key,
  upstreamModelId: row.upstream_model_id,
  upstreamResponseId: row.upstream_response_id,
  expiresAt: row.expires_at,
});

export class SqlOpenAIResponsesUpstreamLinksRepo implements OpenAIResponsesUpstreamLinksRepo {
  constructor(private readonly db: SqlDatabase) {}

  async lookup(
    apiKeyId: string,
    downstreamResponseId: string,
    nowMs: number,
  ): Promise<StoredOpenAIResponsesUpstreamLink | null> {
    const row = await this.db
      .prepare(
        `SELECT
           api_key_id,
           downstream_response_id,
           upstream_id,
           upstream_session_key,
           upstream_model_id,
           upstream_response_id,
           expires_at
         FROM responses_upstream_links
         WHERE api_key_id = ?
           AND downstream_response_id = ?
           AND expires_at > ?`,
      )
      .bind(apiKeyId, downstreamResponseId, nowMs)
      .first<OpenAIResponsesUpstreamLinkRow>();
    return row === null ? null : toStoredLink(row);
  }

  async insert(record: StoredOpenAIResponsesUpstreamLink): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO responses_upstream_links (
           api_key_id,
           downstream_response_id,
           upstream_id,
           upstream_session_key,
           upstream_model_id,
           upstream_response_id,
           expires_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.apiKeyId,
        record.downstreamResponseId,
        record.upstreamId,
        record.upstreamSessionKey,
        record.upstreamModelId,
        record.upstreamResponseId,
        record.expiresAt,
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
    return requireChanges(result, `openaiResponsesUpstreamLinks.delete(${apiKeyId}, ${downstreamResponseId})`) > 0;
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
    return requireChanges(result, 'openaiResponsesUpstreamLinks.deleteExpiredBatch');
  }
}
