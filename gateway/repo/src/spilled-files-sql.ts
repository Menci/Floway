import type { SpilledFilesRepo } from './types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

export class SqlSpilledFilesRepo implements SpilledFilesRepo {
  constructor(private readonly db: SqlDatabase) {}

  async stageInboundPack(
    fileKey: string,
    apiKeyId: string,
    requestId: string,
    collectAfter: number,
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         VALUES (?, 'inbound-json-pack', json_array(?, ?), 'staged', ?)`,
      )
      .bind(fileKey, apiKeyId, requestId, collectAfter)
      .run();
  }

  async renewStagedInboundPacks(fileKeys: readonly string[], collectAfter: number): Promise<void> {
    if (fileKeys.length === 0) return;
    await this.db
      .prepare(
        `UPDATE spilled_files
         SET collect_after = ?
         WHERE owner_kind = 'inbound-json-pack'
           AND state = 'staged'
           AND claim_token IS NULL
           AND file_key IN (SELECT value FROM json_each(?))`,
      )
      .bind(collectAfter, JSON.stringify(fileKeys))
      .run();
  }

  async claimStagedInboundPack(token: string, fileKey: string, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `UPDATE spilled_files
         SET claim_token = ?, claimed_at = ?
         WHERE file_key = ?
           AND owner_kind = 'inbound-json-pack'
           AND state = 'staged'
           AND claim_token IS NULL
         RETURNING file_key`,
      )
      .bind(token, now, fileKey)
      .first<{ file_key: string }>();
    return row !== null;
  }

  async claimCollectible(token: string, now: number, staleClaimedBefore: number, limit: number): Promise<string[]> {
    await this.db
      .prepare(
        `UPDATE spilled_files
         SET claim_token = ?, claimed_at = ?
         WHERE file_key IN (
           SELECT file_key FROM spilled_files
           WHERE state != 'owned'
             AND collect_after <= ?
             AND (claim_token IS NULL OR claimed_at < ?)
           ORDER BY collect_after, file_key
           LIMIT ?
         )`,
      )
      .bind(token, now, now, staleClaimedBefore, limit)
      .run();
    const { results } = await this.db
      .prepare('SELECT file_key FROM spilled_files WHERE claim_token = ? ORDER BY file_key')
      .bind(token)
      .all<{ file_key: string }>();
    return results.map(row => row.file_key);
  }

  async acknowledge(token: string): Promise<number> {
    const result = await this.db.prepare('DELETE FROM spilled_files WHERE claim_token = ?').bind(token).run();
    return result.meta.changes ?? 0;
  }
}
