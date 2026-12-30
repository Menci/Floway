import type {
  PluginKvConditionalWriteResult,
  PluginStorageDeleteFileResult,
  PluginStorageListOptions,
  PluginStorageRepo,
  StoredPluginFileEntry,
  StoredPluginKvEntry,
} from './types.ts';
import type { SqlBindValue, SqlDatabase, SqlResult } from '@floway-dev/platform';

interface PluginKvRow {
  key: string;
  value_json: string;
  version: number;
  expires_at: number | null;
  updated_at: number;
}

interface PluginFileRow {
  key: string;
  storage_key: string;
  content_type: string;
  size_bytes: number;
  expires_at: number | null;
  updated_at: number;
}

const KV_COLUMNS = 'key, value_json, version, expires_at, updated_at';
const FILE_COLUMNS = 'key, storage_key, content_type, size_bytes, expires_at, updated_at';

const toStoredKv = (row: PluginKvRow): StoredPluginKvEntry => ({
  key: row.key,
  valueJson: row.value_json,
  version: row.version,
  expiresAt: row.expires_at,
  updatedAt: row.updated_at,
});

const toStoredFile = (row: PluginFileRow): StoredPluginFileEntry => ({
  key: row.key,
  storageKey: row.storage_key,
  contentType: row.content_type,
  sizeBytes: row.size_bytes,
  expiresAt: row.expires_at,
  updatedAt: row.updated_at,
});

const requireChanges = (result: SqlResult, label: string): number => {
  if (result.meta.changes === undefined) {
    throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  }
  return result.meta.changes;
};

const isKvIncrementTypeConstraintFailure = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('NOT NULL constraint failed: plugin_kv.value_json');

const buildListQuery = (
  table: 'plugin_kv' | 'plugin_files',
  columns: string,
  pluginId: string,
  options: PluginStorageListOptions,
  nowMs: number,
): { readonly sql: string; readonly params: SqlBindValue[] } => {
  const conditions = [
    'plugin_id = ?',
    '(expires_at IS NULL OR expires_at > ?)',
  ];
  const params: SqlBindValue[] = [pluginId, nowMs];

  if (options.prefix !== undefined && options.prefix.length > 0) {
    conditions.push('substr(key, 1, length(?)) = ?');
    params.push(options.prefix, options.prefix);
  }

  let sql = `SELECT ${columns} FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY key ASC`;
  if (options.limit !== undefined) {
    sql += ' LIMIT ?';
    params.push(options.limit);
  }
  return { sql, params };
};

export class SqlPluginStorageRepo implements PluginStorageRepo {
  constructor(private readonly db: SqlDatabase) {}

  async kvGet(pluginId: string, key: string, nowMs: number): Promise<StoredPluginKvEntry | null> {
    const row = await this.db
      .prepare(
        `SELECT ${KV_COLUMNS}
         FROM plugin_kv
         WHERE plugin_id = ?
           AND key = ?
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(pluginId, key, nowMs)
      .first<PluginKvRow>();
    return row ? toStoredKv(row) : null;
  }

  async kvSet(
    pluginId: string,
    key: string,
    valueJson: string,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value_json, version, expires_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           version = CASE
             WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ? THEN 1
             ELSE plugin_kv.version + 1
           END,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         RETURNING version`,
      )
      .bind(pluginId, key, valueJson, expiresAt, nowMs, nowMs)
      .first<{ version: number }>();
    if (row === null) {
      throw new Error(`pluginStorage.kvSet(${pluginId}, ${key}) returned no version`);
    }
    return row.version;
  }

  async kvSetIfAbsent(
    pluginId: string,
    key: string,
    valueJson: string,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<PluginKvConditionalWriteResult> {
    const row = await this.db
      .prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value_json, version, expires_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           version = 1,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         WHERE plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ?
         RETURNING version`,
      )
      .bind(pluginId, key, valueJson, expiresAt, nowMs, nowMs)
      .first<{ version: number }>();
    return row ? { ok: true, version: row.version } : { ok: false };
  }

  async kvCompareAndSet(
    pluginId: string,
    key: string,
    expectedVersion: number,
    valueJson: string,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<PluginKvConditionalWriteResult> {
    const row = await this.db
      .prepare(
        `UPDATE plugin_kv
         SET value_json = ?,
             version = version + 1,
             expires_at = ?,
             updated_at = ?
         WHERE plugin_id = ?
           AND key = ?
           AND version = ?
           AND (expires_at IS NULL OR expires_at > ?)
         RETURNING version`,
      )
      .bind(valueJson, expiresAt, nowMs, pluginId, key, expectedVersion, nowMs)
      .first<{ version: number }>();
    return row ? { ok: true, version: row.version } : { ok: false };
  }

  async kvIncrement(
    pluginId: string,
    key: string,
    delta: number,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<number> {
    if (!Number.isFinite(delta)) {
      throw new RangeError('Plugin KV increment delta must be a finite number');
    }
    const normalizedDelta = delta === 0 ? 0 : delta;
    const initialJson = JSON.stringify(normalizedDelta);

    // Resolving value_json to NULL when an existing live entry is not a finite
    // JSON number (or overflows IEEE 754) trips the NOT NULL column constraint
    // so the statement aborts atomically without modifying the stored row.
    let row: { value_json: string } | null;
    try {
      row = await this.db
        .prepare(
          `INSERT INTO plugin_kv (plugin_id, key, value_json, version, expires_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT (plugin_id, key) DO UPDATE SET
             value_json = CASE
               WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ?
                 THEN excluded.value_json
               WHEN json_valid(plugin_kv.value_json)
                AND json_type(plugin_kv.value_json) IN ('integer', 'real')
                 THEN CASE
                   WHEN abs(CAST((json_extract(plugin_kv.value_json, '$') + ?) AS REAL)) < 9e999
                     THEN json(json_extract(plugin_kv.value_json, '$') + ?)
                   ELSE NULL
                 END
               ELSE NULL
             END,
             version = CASE
               WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ? THEN 1
               ELSE plugin_kv.version + 1
             END,
             expires_at = CASE
               WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ? THEN excluded.expires_at
               ELSE COALESCE(excluded.expires_at, plugin_kv.expires_at)
             END,
             updated_at = excluded.updated_at
           RETURNING value_json`,
        )
        .bind(
          pluginId,
          key,
          initialJson,
          expiresAt,
          nowMs,
          nowMs,
          normalizedDelta,
          normalizedDelta,
          nowMs,
          nowMs,
        )
        .first<{ value_json: string }>();
    } catch (error) {
      if (isKvIncrementTypeConstraintFailure(error)) {
        throw new TypeError(
          `KV entry "${key}" cannot be incremented because its current value is not a finite number or overflowed`,
          { cause: error },
        );
      }
      throw error;
    }

    if (row === null) {
      throw new Error(`pluginStorage.kvIncrement(${pluginId}, ${key}) returned no value`);
    }
    const next = JSON.parse(row.value_json) as number;
    return next === 0 ? 0 : next;
  }

  async kvDelete(pluginId: string, key: string, nowMs: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `DELETE FROM plugin_kv
         WHERE plugin_id = ? AND key = ?
         RETURNING expires_at`,
      )
      .bind(pluginId, key)
      .first<{ expires_at: number | null }>();
    return row !== null && (row.expires_at === null || row.expires_at > nowMs);
  }

  async kvList(
    pluginId: string,
    options: PluginStorageListOptions,
    nowMs: number,
  ): Promise<StoredPluginKvEntry[]> {
    const { sql, params } = buildListQuery('plugin_kv', KV_COLUMNS, pluginId, options, nowMs);
    const { results } = await this.db.prepare(sql).bind(...params).all<PluginKvRow>();
    return results.map(toStoredKv);
  }

  async kvDeleteExpired(nowMs: number, limit?: number): Promise<number> {
    if (limit !== undefined) {
      const result = await this.db
        .prepare(
          `DELETE FROM plugin_kv
           WHERE rowid IN (
             SELECT rowid FROM plugin_kv
             WHERE expires_at IS NOT NULL AND expires_at <= ?
             ORDER BY expires_at, plugin_id, key
             LIMIT ?
           )`,
        )
        .bind(nowMs, limit)
        .run();
      return requireChanges(result, 'pluginStorage.kvDeleteExpired');
    }

    const result = await this.db
      .prepare('DELETE FROM plugin_kv WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .bind(nowMs)
      .run();
    return requireChanges(result, 'pluginStorage.kvDeleteExpired');
  }

  async fileGet(pluginId: string, key: string, nowMs: number): Promise<StoredPluginFileEntry | null> {
    const row = await this.db
      .prepare(
        `SELECT ${FILE_COLUMNS}
         FROM plugin_files
         WHERE plugin_id = ?
           AND key = ?
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(pluginId, key, nowMs)
      .first<PluginFileRow>();
    return row ? toStoredFile(row) : null;
  }

  async filePut(pluginId: string, entry: StoredPluginFileEntry): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO plugin_files (plugin_id, key, storage_key, content_type, size_bytes, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           storage_key = excluded.storage_key,
           content_type = excluded.content_type,
           size_bytes = excluded.size_bytes,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        pluginId,
        entry.key,
        entry.storageKey,
        entry.contentType,
        entry.sizeBytes,
        entry.expiresAt,
        entry.updatedAt,
      )
      .run();
  }

  async fileDelete(pluginId: string, key: string, nowMs: number): Promise<PluginStorageDeleteFileResult> {
    const row = await this.db
      .prepare(
        `DELETE FROM plugin_files
         WHERE plugin_id = ? AND key = ?
         RETURNING storage_key, expires_at`,
      )
      .bind(pluginId, key)
      .first<{ storage_key: string; expires_at: number | null }>();
    if (row === null) {
      return { deleted: false, storageKey: null };
    }
    return {
      deleted: row.expires_at === null || row.expires_at > nowMs,
      storageKey: row.storage_key,
    };
  }

  async fileList(
    pluginId: string,
    options: PluginStorageListOptions,
    nowMs: number,
  ): Promise<StoredPluginFileEntry[]> {
    const { sql, params } = buildListQuery('plugin_files', FILE_COLUMNS, pluginId, options, nowMs);
    const { results } = await this.db.prepare(sql).bind(...params).all<PluginFileRow>();
    return results.map(toStoredFile);
  }

  async fileTakeExpired(nowMs: number, limit: number): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `DELETE FROM plugin_files
         WHERE rowid IN (
           SELECT rowid FROM plugin_files
           WHERE expires_at IS NOT NULL AND expires_at <= ?
           ORDER BY expires_at, plugin_id, key
           LIMIT ?
         )
         RETURNING storage_key`,
      )
      .bind(nowMs, limit)
      .all<{ storage_key: string }>();
    return results.map(row => row.storage_key);
  }

  async deleteAllForPlugin(pluginId: string): Promise<string[]> {
    await this.db
      .prepare('DELETE FROM plugin_kv WHERE plugin_id = ?')
      .bind(pluginId)
      .run();
    const { results } = await this.db
      .prepare('DELETE FROM plugin_files WHERE plugin_id = ? RETURNING storage_key')
      .bind(pluginId)
      .all<{ storage_key: string }>();
    return results.map(row => row.storage_key);
  }
}
