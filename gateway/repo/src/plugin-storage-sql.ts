import type {
  PluginFileDeleteResult,
  PluginKvIncrementTtl,
  PluginStorageListQuery,
  PluginStorageRepo,
  StoredPluginFileEntry,
  StoredPluginKvEntry,
} from './types.ts';
import type {
  PluginKvConditionalWriteResult,
  PluginStorageListPage,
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

const utf8Encoder = new TextEncoder();

export const compareUtf8Bytes = (left: string, right: string): number => {
  const a = utf8Encoder.encode(left);
  const b = utf8Encoder.encode(right);
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
};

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

const toListPage = <TRow extends { readonly key: string }, TEntry>(
  rows: readonly TRow[],
  limit: number,
  mapRow: (row: TRow) => TEntry,
): PluginStorageListPage<TEntry> => {
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: slice.map(mapRow),
    nextCursor: hasMore ? slice[limit - 1]!.key : null,
  };
};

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
  options: PluginStorageListQuery,
  nowMs: number,
): { readonly sql: string; readonly params: SqlBindValue[] } => {
  const conditions = [
    'plugin_id = ?',
    '(expires_at IS NULL OR expires_at > ?)',
  ];
  const params: SqlBindValue[] = [pluginId, nowMs];

  const prefix = options.prefix !== undefined && options.prefix.length > 0
    ? options.prefix.toWellFormed()
    : null;
  const cursor = options.cursor !== undefined
    ? options.cursor.toWellFormed()
    : null;

  // Collapse overlapping prefix and cursor lower bounds into one predicate so
  // SQLite seeks directly to the tighter bound on the (plugin_id, key) index
  // instead of seeking to prefix and skipping rows <= cursor via a residual
  // key filter.
  if (prefix !== null) {
    const upperBound = nextPrefixBound(prefix);
    if (cursor !== null && compareUtf8Bytes(cursor, prefix) >= 0) {
      conditions.push('key > ?');
      params.push(cursor);
    } else {
      conditions.push('key >= ?');
      params.push(prefix);
    }
    if (upperBound !== null) {
      conditions.push('key < ?');
      params.push(upperBound);
    }
  } else if (cursor !== null) {
    conditions.push('key > ?');
    params.push(cursor);
  }

  const sql = `SELECT ${columns} FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY key ASC LIMIT ?`;
  params.push(options.limit + 1);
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
             WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at THEN 1
             ELSE plugin_kv.version + 1
           END,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         RETURNING version`,
      )
      .bind(pluginId, key, valueJson, expiresAt, nowMs)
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
         WHERE plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at
         RETURNING version`,
      )
      .bind(pluginId, key, valueJson, expiresAt, nowMs)
      .first<{ version: number }>();
    return row ? { ok: true, version: row.version } : { ok: false };
  }

  async kvCompareAndSet(
    pluginId: string,
    key: string,
    expectedVersion: number,
    valueJson: string,
    expiresAt: number | null | undefined,
    nowMs: number,
  ): Promise<PluginKvConditionalWriteResult> {
    const setClauses = ['value_json = ?', 'version = version + 1'];
    const params: SqlBindValue[] = [valueJson];
    if (expiresAt !== undefined) {
      setClauses.push('expires_at = ?');
      params.push(expiresAt);
    }
    setClauses.push('updated_at = ?');
    params.push(nowMs, pluginId, key, expectedVersion, nowMs);

    const row = await this.db
      .prepare(
        `UPDATE plugin_kv
         SET ${setClauses.join(', ')}
         WHERE plugin_id = ?
           AND key = ?
           AND version = ?
           AND (expires_at IS NULL OR expires_at > ?)
         RETURNING version`,
      )
      .bind(...params)
      .first<{ version: number }>();
    return row ? { ok: true, version: row.version } : { ok: false };
  }

  async kvIncrement(
    pluginId: string,
    key: string,
    delta: number,
    ttl: PluginKvIncrementTtl | null,
    nowMs: number,
  ): Promise<number> {
    // Bind `delta` as JSON text parsed via `json_extract(excluded.value_json, '$')`
    // so drivers that bind JS numbers as REAL (`node:sqlite`) preserve SQLite
    // INTEGER arithmetic above 10^15 without `json(REAL)` `%!.15g` truncation.
    const deltaJson = JSON.stringify(delta);
    const insertExpiresAt = ttl?.expiresAt ?? null;
    const preserveLiveTtl = ttl === null || ttl.mode === 'create-only';
    const expiresAtExpr = preserveLiveTtl
      ? `CASE
           WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at
             THEN excluded.expires_at
           ELSE plugin_kv.expires_at
         END`
      : 'excluded.expires_at';

    // Gating DO UPDATE with WHERE leaves live non-numeric or IEEE 754–overflowing
    // rows unmodified and returns no row; `9e999` is SQLite `+Infinity` and
    // `CAST(... AS REAL)` avoids `abs(INT64_MIN)` integer overflow.
    const row = await this.db
      .prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value_json, version, expires_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           value_json = CASE
             WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at
               THEN excluded.value_json
             ELSE json(json_extract(plugin_kv.value_json, '$') + json_extract(excluded.value_json, '$'))
           END,
           version = CASE
             WHEN plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at THEN 1
             ELSE plugin_kv.version + 1
           END,
           expires_at = ${expiresAtExpr},
           updated_at = excluded.updated_at
         WHERE (plugin_kv.expires_at IS NOT NULL AND plugin_kv.expires_at <= excluded.updated_at)
            OR (
              CASE
                WHEN json_type(plugin_kv.value_json) IN ('integer', 'real')
                  THEN abs(CAST((json_extract(plugin_kv.value_json, '$') + json_extract(excluded.value_json, '$')) AS REAL)) < 9e999
                ELSE 0
              END
            )
         RETURNING value_json`,
      )
      .bind(pluginId, key, deltaJson, insertExpiresAt, nowMs)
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
    options: PluginStorageListQuery,
    nowMs: number,
  ): Promise<PluginStorageListPage<StoredPluginKvEntry>> {
    const { sql, params } = buildListQuery('plugin_kv', KV_COLUMNS, pluginId, options, nowMs);
    const { results } = await this.db.prepare(sql).bind(...params).all<PluginKvRow>();
    return toListPage(results, options.limit, toStoredKv);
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
    options: PluginStorageListQuery,
    nowMs: number,
  ): Promise<PluginStorageListPage<StoredPluginFileEntry>> {
    const { sql, params } = buildListQuery('plugin_files', FILE_COLUMNS, pluginId, options, nowMs);
    const { results } = await this.db.prepare(sql).bind(...params).all<PluginFileRow>();
    return toListPage(results, options.limit, toStoredFile);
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
