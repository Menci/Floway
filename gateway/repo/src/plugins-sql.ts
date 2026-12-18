import type {
  PluginsRepo,
  StoredPluginRecord,
  StoredPluginServerEvaluation,
  StoredPluginServerStatus,
} from './types.ts';
import type { SqlDatabase } from '@floway-dev/platform';

interface PluginRow {
  id: string;
  name: string;
  version: string;
  sha256: string;
  archive_key: string;
  manifest_json: string;
  enabled: number;
  server_status: StoredPluginServerStatus | null;
  server_diagnostics_json: string | null;
  server_compat_fingerprint: string | null;
  created_at: string;
  updated_at: string;
}

const PLUGIN_COLUMNS =
  'id, name, version, sha256, archive_key, manifest_json, enabled, server_status, server_diagnostics_json, server_compat_fingerprint, created_at, updated_at';

const toStoredPlugin = (row: PluginRow): StoredPluginRecord => ({
  id: row.id,
  name: row.name,
  version: row.version,
  sha256: row.sha256,
  archiveKey: row.archive_key,
  manifestJson: row.manifest_json,
  enabled: row.enabled === 1,
  serverStatus: row.server_status,
  serverDiagnosticsJson: row.server_diagnostics_json,
  serverCompatFingerprint: row.server_compat_fingerprint,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const bindPluginValues = (record: StoredPluginRecord) => [
  record.id,
  record.name,
  record.version,
  record.sha256,
  record.archiveKey,
  record.manifestJson,
  record.enabled ? 1 : 0,
  record.serverStatus,
  record.serverDiagnosticsJson,
  record.serverCompatFingerprint,
  record.createdAt,
  record.updatedAt,
] as const;

export class SqlPluginsRepo implements PluginsRepo {
  constructor(private readonly db: SqlDatabase) {}

  async list(): Promise<StoredPluginRecord[]> {
    const { results } = await this.db
      .prepare(`SELECT ${PLUGIN_COLUMNS} FROM plugins ORDER BY created_at, id`)
      .all<PluginRow>();
    return results.map(toStoredPlugin);
  }

  async getById(id: string): Promise<StoredPluginRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${PLUGIN_COLUMNS} FROM plugins WHERE id = ?`)
      .bind(id)
      .first<PluginRow>();
    return row ? toStoredPlugin(row) : null;
  }

  async insert(record: StoredPluginRecord): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO plugins (${PLUGIN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(...bindPluginValues(record))
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async update(record: StoredPluginRecord): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE plugins SET
           name = ?,
           version = ?,
           sha256 = ?,
           archive_key = ?,
           manifest_json = ?,
           enabled = ?,
           server_status = ?,
           server_diagnostics_json = ?,
           server_compat_fingerprint = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        record.name,
        record.version,
        record.sha256,
        record.archiveKey,
        record.manifestJson,
        record.enabled ? 1 : 0,
        record.serverStatus,
        record.serverDiagnosticsJson,
        record.serverCompatFingerprint,
        record.updatedAt,
        record.id,
      )
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async upsert(record: StoredPluginRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO plugins (${PLUGIN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           version = excluded.version,
           sha256 = excluded.sha256,
           archive_key = excluded.archive_key,
           manifest_json = excluded.manifest_json,
           enabled = excluded.enabled,
           server_status = excluded.server_status,
           server_diagnostics_json = excluded.server_diagnostics_json,
           server_compat_fingerprint = excluded.server_compat_fingerprint,
           updated_at = excluded.updated_at`,
      )
      .bind(...bindPluginValues(record))
      .run();
  }

  async updateServerEvaluation(
    id: string,
    sha256: string,
    evaluation: StoredPluginServerEvaluation,
  ): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE plugins
         SET server_status = ?, server_diagnostics_json = ?, server_compat_fingerprint = ?
         WHERE id = ? AND sha256 = ?`,
      )
      .bind(
        evaluation.serverStatus,
        evaluation.serverDiagnosticsJson,
        evaluation.serverCompatFingerprint,
        id,
        sha256,
      )
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async setEnabled(id: string, enabled: boolean, updatedAt: string): Promise<boolean> {
    const result = await this.db
      .prepare('UPDATE plugins SET enabled = ?, updated_at = ? WHERE id = ?')
      .bind(enabled ? 1 : 0, updatedAt, id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const result = await this.db
      .prepare('DELETE FROM plugins WHERE id = ?')
      .bind(id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }
}
