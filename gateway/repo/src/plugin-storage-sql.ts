import type {
  PluginFileDeleteResult,
  PluginStorageRepo,
  StoredPluginFileEntry,
  StoredPluginKvEntry,
} from './types.ts';
import type {
  PluginKvConditionalWriteResult,
  PluginStorageListOptions,
} from '@floway-dev/gateway-plugins-shared';
import type { SqlBindValue, SqlDatabase } from '@floway-dev/platform';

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

// Computes the exclusive UTF-8 / Unicode-scalar upper bound for a well-formed
// UTF-16 prefix range scan (`key >= prefix AND key < upper`). Returns `null`
// when empty or every scalar in `prefix` is U+10FFFF.
const nextPrefixBound = (prefix: string): string | null => {
  let end = prefix.length;
  while (end > 0) {
    const low = prefix.charCodeAt(end - 1);
    let start = end - 1;
    let cp = low;
    if (low >= 0xDC00 && low <= 0xDFFF) {
      start -= 1;
      const high = prefix.charCodeAt(start);
      cp = ((high - 0xD800) << 10) + (low - 0xDC00) + 0x10000;
    }
    if (cp !== 0x10FFFF) {
      const nextCp = cp === 0xD7FF ? 0xE000 : cp + 1;
      return prefix.slice(0, start) + String.fromCodePoint(nextCp);
    }
    end = start;
  }
  return null;
};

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
    const prefix = options.prefix.toWellFormed();
    const upperBound = nextPrefixBound(prefix);
    if (upperBound === null) {
      conditions.push('key >= ?');
      params.push(prefix);
    } else {
      conditions.push('key >= ?', 'key < ?');
      params.push(prefix, upperBound);
    }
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
    // Bind `delta` as JSON text parsed via `json_extract(?, '$')` so drivers
    // that bind JS numbers as REAL (`node:sqlite`) preserve SQLite INTEGER
    // arithmetic above 10^15 without `json(REAL)` `%!.15g` truncation.
    const deltaJson = JSON.stringify(delta);

    // Gating DO UPDATE with WHERE leaves live non-numeric or IEEE 754–overflowing
    // rows unmodified and returns no row; `9e999` is SQLite `+Infinity` and
    // `CAST(... AS REAL)` avoids `abs(INT64_MIN)` integer overflow.
    const row = await this.db
      .prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value_json, version, expires_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           value_json = CASE
             WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ?
               THEN excluded.value_json
             ELSE json(json_extract(plugin_kv.value_json, '$') + json_extract(?, '$'))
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
         WHERE (plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= ?)
            OR (
              CASE
                WHEN json_type(plugin_kv.value_json) IN ('integer', 'real')
                  THEN abs(CAST((json_extract(plugin_kv.value_json, '$') + json_extract(?, '$')) AS REAL)) < 9e999
                ELSE 0
              END
            )
         RETURNING value_json`,
      )
      .bind(
        pluginId,
        key,
        deltaJson,
        expiresAt,
        nowMs,
        nowMs,
        deltaJson,
        nowMs,
        nowMs,
        nowMs,
        deltaJson,
      )
      .first<{ value_json: string }>();

    if (row === null) {
      throw new TypeError(
        `KV entry "${key}" cannot be incremented because its current value is not a finite number or overflowed`,
      );
    }
    return JSON.parse(row.value_json) as number;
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

  async kvDeleteExpired(nowMs: number, limit: number): Promise<number> {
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
    if (result.meta.changes === undefined) {
      throw new Error('SQLite driver omitted meta.changes for pluginStorage.kvDeleteExpired');
    }
    return result.meta.changes;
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

  async fileDelete(pluginId: string, key: string, nowMs: number): Promise<PluginFileDeleteResult> {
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

  async fileDeleteExpired(nowMs: number, limit: number): Promise<string[]> {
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
