import { parseServerSecret } from '../server-secret.ts';
import { SPILLED_FILE_STAGE_GRACE_MS } from '../spilled-files-policy.ts';
import { runStatements } from '../sql-batch.ts';
import type {
  OpenAIResponsesItemsRepo,
  OpenAIResponsesSnapshotsRepo,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
} from '../types.ts';
import { scopedOpenAIResponsesKey } from './clone.ts';
import {
  createInternalOpenAIResponsesHasher,
  type InternalOpenAIResponsesHasher,
} from './hash.ts';
import {
  prepareStoredOpenAIResponsesPayload,
  writePreparedStoredOpenAIResponsesPayload,
  parseStoredOpenAIResponsesPayload,
  type PreparedStoredOpenAIResponsesPayload,
} from './payload.ts';
import { quantizeOpenAIResponsesRefreshedAt, OPENAI_RESPONSES_REFRESH_GRANULARITY_MS } from './retention.ts';
import { decodeOpenAIResponsesSnapshotItemIds, encodeOpenAIResponsesSnapshotItemIds } from './snapshot-codec.ts';
import type { FileStore, SqlDatabase, SqlPreparedStatement, SqlResult } from '@floway-dev/platform';

// The schema keeps the pre-rename spelling — `responses_items`,
// `responses_snapshots`, and the indices and triggers over them.
// `responses_items` is the largest table this deployment carries and a rename
// of it is not viable there, so the SQL below deliberately reads names the
// surrounding code no longer uses.

const OPENAI_RESPONSES_ITEM_COLUMNS = 'id, api_key_id, payload_json, item_hash, payload_hash, payload_file_key, refreshed_at';
const OPENAI_RESPONSES_ITEM_METADATA_COLUMNS = 'id, api_key_id, item_hash, payload_hash, refreshed_at';
const OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE = 80;
const OPENAI_RESPONSES_INSERT_CHUNK_SIZE = 14;
const OPENAI_RESPONSES_BLOB_INSERT_CHUNK_SIZE = 15;
const OPENAI_RESPONSES_REFRESH_CHUNK_SIZE = 45;
const MAX_CACHED_HASHERS = 64;

const mapSequentially = async <T, U>(values: readonly T[], mapper: (value: T) => Promise<U>): Promise<U[]> => {
  const mapped: U[] = [];
  for (const value of values) mapped.push(await mapper(value));
  return mapped;
};

const requireApiKeyHasher = (
  hashers: ReadonlyMap<string, InternalOpenAIResponsesHasher>,
  item: Pick<StoredOpenAIResponsesItem, 'id' | 'apiKeyId'>,
  missingMessage: string,
): InternalOpenAIResponsesHasher => {
  const hasher = hashers.get(item.apiKeyId);
  if (hasher === undefined) throw new Error(missingMessage);
  return hasher;
};

interface HashedOpenAIResponsesItem {
  item: StoredOpenAIResponsesItem;
  readonly hasher: InternalOpenAIResponsesHasher;
  readonly payloadHash: string;
}

interface OpenAIResponsesItemMetadataRow {
  id: string;
  api_key_id: string;
  item_hash: string;
  payload_hash: string;
  refreshed_at: number;
}

const assertMatchingItemMetadata = (
  expected: Pick<StoredOpenAIResponsesItem, 'id' | 'apiKeyId' | 'itemHash'>,
  expectedPayloadHash: string,
  actual: OpenAIResponsesItemMetadataRow,
): void => {
  if (
    expected.id !== actual.id
    || expected.apiKeyId !== actual.api_key_id
    || expected.itemHash !== actual.item_hash
    || expectedPayloadHash !== actual.payload_hash
  ) {
    throw new Error(`OpenAI Responses item id collision: ${expected.id}`);
  }
};

const uniqueHashedOpenAIResponsesItems = (
  items: readonly StoredOpenAIResponsesItem[],
  hashers: ReadonlyMap<string, InternalOpenAIResponsesHasher>,
  missingHasherMessage: (id: string) => string,
): HashedOpenAIResponsesItem[] => {
  const unique = new Map<string, HashedOpenAIResponsesItem>();
  for (const source of items) {
    const hasher = requireApiKeyHasher(hashers, source, missingHasherMessage(source.id));
    const item = { ...source, refreshedAt: quantizeOpenAIResponsesRefreshedAt(source.refreshedAt) };
    const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
    const existing = unique.get(key);
    if (existing === undefined) {
      unique.set(key, { item, hasher, payloadHash: hasher.hashValue(item.payload) });
      continue;
    }
    if (
      item.itemHash !== existing.item.itemHash
      || (item.payload !== existing.item.payload && hasher.hashValue(item.payload) !== existing.payloadHash)
    ) {
      throw new Error(`OpenAI Responses item id collision: ${item.id}`);
    }
    if (existing.item.refreshedAt < item.refreshedAt) {
      existing.item = { ...existing.item, refreshedAt: item.refreshedAt };
    }
  }
  return [...unique.values()];
};

interface OpenAIResponsesItemRow {
  id: string;
  api_key_id: string;
  payload_json: string;
  item_hash: string;
  payload_hash: string;
  payload_file_key: string | null;
  refreshed_at: number;
}

const toStoredOpenAIResponsesItem = async (
  row: OpenAIResponsesItemRow,
  fileStore?: FileStore,
): Promise<StoredOpenAIResponsesItem | null> => {
  const payload = await parseStoredOpenAIResponsesPayload(row.id, row.payload_json, row.payload_file_key, fileStore);
  if (payload === null) return null;
  return {
    id: row.id,
    apiKeyId: row.api_key_id,
    payload,
    itemHash: row.item_hash,
    refreshedAt: row.refreshed_at,
  };
};

interface PreparedOpenAIResponsesItem {
  item: StoredOpenAIResponsesItem;
  payload: PreparedStoredOpenAIResponsesPayload;
  payloadHash: string;
}

const EFFECTIVE_RESPONSES_RETENTION_SQL = `COALESCE(
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'global' AND scope_id = 'global'),
  0
)`;

export class SqlOpenAIResponsesItemsRepo implements OpenAIResponsesItemsRepo {
  private readonly hasherBySecret = new Map<string, InternalOpenAIResponsesHasher>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly fileStore?: FileStore,
  ) {}

  private getOrCreateHasher(serverSecret: string): InternalOpenAIResponsesHasher {
    const cached = this.hasherBySecret.get(serverSecret);
    if (cached !== undefined) {
      this.hasherBySecret.delete(serverSecret);
      this.hasherBySecret.set(serverSecret, cached);
      return cached;
    }
    const hasher = createInternalOpenAIResponsesHasher(serverSecret);
    if (this.hasherBySecret.size >= MAX_CACHED_HASHERS) {
      const oldestKey = this.hasherBySecret.keys().next().value;
      if (oldestKey !== undefined) this.hasherBySecret.delete(oldestKey);
    }
    this.hasherBySecret.set(serverSecret, hasher);
    return hasher;
  }

  async lookupMany(apiKeyId: string, ids: readonly string[], earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesItem[]> {
    const rows = await this.lookupByColumn(apiKeyId, 'id', ids, earliestVisibleCutoff);
    const order = new Map([...new Set(ids)].map((id, index) => [id, index]));
    return rows.toSorted((a, b) => order.get(a.id)! - order.get(b.id)!);
  }

  async lookupManyByItemHash(apiKeyId: string, hashes: readonly string[], earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesItem[]> {
    return await this.lookupByColumn(apiKeyId, 'item_hash', hashes, earliestVisibleCutoff);
  }

  private async lookupByColumn(
    apiKeyId: string,
    column: 'id' | 'item_hash',
    values: readonly string[],
    earliestVisibleCutoff: number,
  ): Promise<StoredOpenAIResponsesItem[]> {
    const unique = [...new Set(values)];
    if (unique.length === 0) return [];
    const queries: Promise<SqlResult<OpenAIResponsesItemRow>>[] = [];
    for (let index = 0; index < unique.length; index += OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE) {
      const chunk = unique.slice(index, index + OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const orderSql = column === 'item_hash' ? ' ORDER BY refreshed_at DESC, id ASC' : '';
      queries.push(this.db
        .prepare(
          `SELECT ${OPENAI_RESPONSES_ITEM_COLUMNS} FROM responses_items
           WHERE api_key_id = ?
             AND refreshed_at >= ?
             AND json_extract(payload_json, '$.version') = 3
             AND ${column} IN (${placeholders})${orderSql}`,
        )
        .bind(apiKeyId, earliestVisibleCutoff, ...chunk)
        .all<OpenAIResponsesItemRow>());
    }
    const rows = (await Promise.all(queries)).flatMap(result => result.results);
    const hydrated = await mapSequentially(rows, async row => await this.hydrateCurrentItem(row, earliestVisibleCutoff));
    const wanted = new Set(unique);
    return hydrated.flatMap(item =>
      item !== null && (column === 'id' ? wanted.has(item.id) : wanted.has(item.itemHash))
        ? [item]
        : []);
  }

  private async hydrateCurrentItem(initialRow: OpenAIResponsesItemRow, earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesItem | null> {
    let row = initialRow;
    for (;;) {
      try {
        return await toStoredOpenAIResponsesItem(row, this.fileStore);
      } catch (error) {
        const current = await this.db
          .prepare(
            `SELECT ${OPENAI_RESPONSES_ITEM_COLUMNS} FROM responses_items
             WHERE id = ? AND api_key_id = ? AND refreshed_at >= ?
               AND json_extract(payload_json, '$.version') = 3`,
          )
          .bind(row.id, row.api_key_id, earliestVisibleCutoff)
          .first<OpenAIResponsesItemRow>();
        if (current === null) return null;
        if (current.payload_json === row.payload_json && current.payload_file_key === row.payload_file_key) throw error;
        row = current;
      }
    }
  }

  private async loadHashersByApiKeyId(
    apiKeyIds: Iterable<string>,
  ): Promise<Map<string, InternalOpenAIResponsesHasher>> {
    const unique = [...new Set(apiKeyIds)];
    if (unique.length === 0) return new Map();
    const queries: Promise<SqlResult<{ id: string; server_secret: string }>>[] = [];
    for (let index = 0; index < unique.length; index += OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE) {
      const chunk = unique.slice(index, index + OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      queries.push(this.db
        .prepare(`SELECT id, server_secret FROM api_keys WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all<{ id: string; server_secret: string }>());
    }
    const rows = (await Promise.all(queries)).flatMap(result => result.results);
    return new Map(rows.map(row => [
      row.id,
      this.getOrCreateHasher(parseServerSecret(row.server_secret, `api_keys.server_secret for id=${row.id}`)),
    ]));
  }

  async insertMany(
    items: readonly StoredOpenAIResponsesItem[],
    earliestVisibleCutoff: number,
    sourceFileStore?: FileStore,
  ): Promise<void> {
    if (items.length === 0) return;
    // Compare against stored v3 `item_hash` and `payload_hash` metadata instead
    // of hydrating and re-hashing full gzipped payloads; every v3 write stores
    // `payload_hash` atomically alongside `payload_json`.
    const [hashers, existing] = await Promise.all([
      this.loadHashersByApiKeyId(items.map(item => item.apiKeyId)),
      this.lookupExistingMetadata(items, earliestVisibleCutoff),
    ]);
    const unique = uniqueHashedOpenAIResponsesItems(
      items,
      hashers,
      id => `OpenAI Responses item disappeared after insert: ${id}`,
    );
    for (const entry of unique) {
      const actual = existing.get(scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id));
      if (actual !== undefined) assertMatchingItemMetadata(entry.item, entry.payloadHash, actual);
    }

    const pending = unique.filter(entry => !existing.has(scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id)));
    let persisted = new Map<string, OpenAIResponsesItemMetadataRow>();
    if (pending.length > 0) {
      const readerStore = sourceFileStore ?? this.fileStore;
      const prepared = await mapSequentially(pending, async ({ item, hasher, payloadHash }) => ({
        item,
        payload: await prepareStoredOpenAIResponsesPayload(
          item.id,
          item.apiKeyId,
          item.payload,
          hasher,
          readerStore,
        ),
        payloadHash,
      }));
      await this.stageFiles(prepared);
      for (const entry of prepared) {
        await writePreparedStoredOpenAIResponsesPayload(entry.payload, this.fileStore, readerStore);
      }

      const statements: SqlPreparedStatement[] = [];
      for (let index = 0; index < prepared.length; index += OPENAI_RESPONSES_INSERT_CHUNK_SIZE) {
        const chunk = prepared.slice(index, index + OPENAI_RESPONSES_INSERT_CHUNK_SIZE);
        const values = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
        statements.push(this.db
          .prepare(
            `WITH incoming (${OPENAI_RESPONSES_ITEM_COLUMNS}) AS (VALUES ${values})
             INSERT INTO responses_items (${OPENAI_RESPONSES_ITEM_COLUMNS})
             SELECT incoming.* FROM incoming
             JOIN api_keys ON api_keys.id = incoming.api_key_id
             WHERE true
             ON CONFLICT (id, api_key_id) DO UPDATE SET
               payload_json = excluded.payload_json,
               item_hash = excluded.item_hash,
               payload_hash = excluded.payload_hash,
               payload_file_key = excluded.payload_file_key,
               refreshed_at = excluded.refreshed_at
             WHERE responses_items.refreshed_at < ?
                OR json_extract(responses_items.payload_json, '$.version') IS NOT 3`,
          )
          .bind(
            ...chunk.flatMap(({ item, payload, payloadHash }) => [
              item.id,
              item.apiKeyId,
              payload.payloadJson,
              item.itemHash,
              payloadHash,
              payload.file?.key ?? null,
              item.refreshedAt,
            ]),
            earliestVisibleCutoff,
          ));
      }

      const blobAdoptions = prepared.flatMap(({ item, payload }) =>
        payload.blobs.map(blob => ({
          apiKeyId: item.apiKeyId,
          itemId: item.id,
          blobIndex: blob.blobIndex,
          fileKey: blob.fileKey,
          skeletonSha256: payload.skeletonSha256,
          payloadFileKey: payload.file?.key ?? null,
        })));
      for (let index = 0; index < blobAdoptions.length; index += OPENAI_RESPONSES_BLOB_INSERT_CHUNK_SIZE) {
        const chunk = blobAdoptions.slice(index, index + OPENAI_RESPONSES_BLOB_INSERT_CHUNK_SIZE);
        const values = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        statements.push(this.db
          .prepare(
            `WITH incoming (api_key_id, item_id, blob_index, file_key, skeleton_sha256, payload_file_key) AS (VALUES ${values})
             INSERT INTO responses_item_blobs (api_key_id, item_id, blob_index, file_key)
             SELECT incoming.api_key_id, incoming.item_id, incoming.blob_index, incoming.file_key
             FROM incoming
             JOIN responses_items
               ON responses_items.api_key_id = incoming.api_key_id
              AND responses_items.id = incoming.item_id
              AND json_extract(responses_items.payload_json, '$.version') = 3
              AND json_extract(responses_items.payload_json, '$.sha256') = incoming.skeleton_sha256
              AND responses_items.payload_file_key IS incoming.payload_file_key`,
          )
          .bind(
            ...chunk.flatMap(entry => [
              entry.apiKeyId,
              entry.itemId,
              entry.blobIndex,
              entry.fileKey,
              entry.skeletonSha256,
              entry.payloadFileKey,
            ]),
          ));
      }
      await runStatements(this.db, statements);

      persisted = await this.lookupExistingMetadata(pending.map(entry => entry.item), earliestVisibleCutoff);
      for (const entry of pending) {
        const actual = persisted.get(scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id));
        if (actual === undefined) throw new Error(`OpenAI Responses item disappeared after insert: ${entry.item.id}`);
        assertMatchingItemMetadata(entry.item, entry.payloadHash, actual);
      }
    }

    const refreshGroups = Map.groupBy(unique.filter(entry => {
      const key = scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id);
      const actual = persisted.get(key) ?? existing.get(key)!;
      return actual.refreshed_at < entry.item.refreshedAt;
    }), entry => entry.item.refreshedAt);
    for (const [refreshedAt, group] of refreshGroups) {
      await this.refreshHashedItems(group, refreshedAt, earliestVisibleCutoff);
    }
  }

  private async stageFiles(prepared: readonly PreparedOpenAIResponsesItem[]): Promise<void> {
    const files = prepared.flatMap(({ item, payload }) => [
      ...(payload.file === null
        ? []
        : [{
            fileKey: payload.file.key,
            ownerKind: 'responses-item',
            apiKeyId: item.apiKeyId,
            itemId: item.id,
            blobIndex: null,
          }]),
      ...payload.blobs.map(blob => ({
        fileKey: blob.fileKey,
        ownerKind: 'responses-item-blob',
        apiKeyId: item.apiKeyId,
        itemId: item.id,
        blobIndex: blob.blobIndex,
      })),
    ]);
    if (files.length === 0) return;
    await this.db
      .prepare(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         SELECT
           json_extract(value, '$.fileKey'),
           json_extract(value, '$.ownerKind'),
           CASE
             WHEN json_extract(value, '$.ownerKind') = 'responses-item-blob'
             THEN json_array(
               json_extract(value, '$.apiKeyId'),
               json_extract(value, '$.itemId'),
               CAST(json_extract(value, '$.blobIndex') AS INTEGER)
             )
             ELSE json_array(
               json_extract(value, '$.apiKeyId'),
               json_extract(value, '$.itemId')
             )
           END,
           'staged',
           ?
         FROM json_each(?)`,
      )
      .bind(Date.now() + SPILLED_FILE_STAGE_GRACE_MS, JSON.stringify(files))
      .run();
  }

  private async lookupExistingMetadata(
    items: readonly Pick<StoredOpenAIResponsesItem, 'id' | 'apiKeyId'>[],
    earliestVisibleCutoff: number,
  ): Promise<Map<string, OpenAIResponsesItemMetadataRow>> {
    const idsByApiKey = Map.groupBy(items, item => item.apiKeyId);
    const queries: Promise<SqlResult<OpenAIResponsesItemMetadataRow>>[] = [];
    for (const [apiKeyId, scoped] of idsByApiKey) {
      const uniqueIds = [...new Set(scoped.map(item => item.id))];
      for (let index = 0; index < uniqueIds.length; index += OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(index, index + OPENAI_RESPONSES_IN_QUERY_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        queries.push(this.db
          .prepare(
            `SELECT ${OPENAI_RESPONSES_ITEM_METADATA_COLUMNS} FROM responses_items
             WHERE api_key_id = ?
               AND refreshed_at >= ?
               AND json_extract(payload_json, '$.version') = 3
               AND id IN (${placeholders})`,
          )
          .bind(apiKeyId, earliestVisibleCutoff, ...chunk)
          .all<OpenAIResponsesItemMetadataRow>());
      }
    }
    const rows = (await Promise.all(queries)).flatMap(result => result.results);
    return new Map(rows.map(row => [scopedOpenAIResponsesKey(row.api_key_id, row.id), row]));
  }

  async refreshMany(
    items: readonly StoredOpenAIResponsesItem[],
    refreshedAt: number,
    earliestVisibleCutoff: number,
  ): Promise<void> {
    if (items.length === 0) return;
    const hashers = await this.loadHashersByApiKeyId(items.map(item => item.apiKeyId));
    const unique = uniqueHashedOpenAIResponsesItems(
      items,
      hashers,
      id => `OpenAI Responses item disappeared before retention refresh: ${id}`,
    );
    await this.refreshHashedItems(unique, refreshedAt, earliestVisibleCutoff);
  }

  private async refreshHashedItems(
    entries: readonly HashedOpenAIResponsesItem[],
    refreshedAt: number,
    earliestVisibleCutoff: number,
  ): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const entriesByApiKey = Map.groupBy(entries, entry => entry.item.apiKeyId);
    const statements: SqlPreparedStatement[] = [];
    for (const [apiKeyId, scoped] of entriesByApiKey) {
      for (let index = 0; index < scoped.length; index += OPENAI_RESPONSES_REFRESH_CHUNK_SIZE) {
        const chunk = scoped.slice(index, index + OPENAI_RESPONSES_REFRESH_CHUNK_SIZE);
        const values = chunk.map(() => '(?, ?)').join(', ');
        statements.push(this.db
          .prepare(
            `WITH expected (id, payload_hash) AS (VALUES ${values})
             UPDATE responses_items SET refreshed_at = ?
             WHERE api_key_id = ?
               AND refreshed_at >= ?
               AND refreshed_at < ?
               AND json_extract(payload_json, '$.version') = 3
               AND EXISTS (
                 SELECT 1 FROM expected
                 WHERE expected.id = responses_items.id
                   AND expected.payload_hash = responses_items.payload_hash
               )`,
          )
          .bind(
            ...chunk.flatMap(({ item, payloadHash }) => [item.id, payloadHash]),
            quantizedRefreshedAt,
            apiKeyId,
            earliestVisibleCutoff,
            quantizedRefreshedAt,
          ));
      }
    }
    await runStatements(this.db, statements);
    const persisted = await this.lookupExistingMetadata(entries.map(entry => entry.item), earliestVisibleCutoff);
    const missing = entries.find(entry => !persisted.has(scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id)));
    if (missing !== undefined) throw new Error(`OpenAI Responses item disappeared before retention refresh: ${missing.item.id}`);
    for (const entry of entries) {
      assertMatchingItemMetadata(
        entry.item,
        entry.payloadHash,
        persisted.get(scopedOpenAIResponsesKey(entry.item.apiKeyId, entry.item.id))!,
      );
    }
  }

  async deleteExpiredBatch(apiKeyId: string, now: number, limit: number): Promise<number> {
    // D1 derives meta.changes from total_changes(), so payload retirement
    // triggers can inflate it. RETURNING counts only OpenAI Responses item rows.
    // https://github.com/cloudflare/workerd/blob/0c0f9656d3f78c75a7dc011e0c17dd85e438b44c/src/cloudflare/internal/test/d1/d1-mock.js#L83-L131
    // https://www.sqlite.org/c3ref/total_changes.html
    // https://www.sqlite.org/lang_returning.html
    const active = await this.db
      .prepare(
        `DELETE FROM responses_items WHERE rowid IN (
           SELECT stored.rowid
           FROM api_keys
           CROSS JOIN responses_items AS stored
           WHERE api_keys.id = ?
             AND api_keys.deleted_at IS NULL
             AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             AND stored.api_key_id = api_keys.id
             AND stored.refreshed_at < ? - (${EFFECTIVE_RESPONSES_RETENTION_SQL}) * 1000
           ORDER BY stored.refreshed_at, stored.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(apiKeyId, now - OPENAI_RESPONSES_REFRESH_GRANULARITY_MS, limit)
      .all<{ rowid: number }>();
    const activeDeleted = active.results.length;
    if (activeDeleted >= limit) return activeDeleted;
    const inactive = await this.db
      .prepare(
        `DELETE FROM responses_items WHERE rowid IN (
           SELECT stored.rowid FROM responses_items AS stored
           WHERE stored.api_key_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM api_keys
               WHERE api_keys.id = stored.api_key_id
                 AND api_keys.deleted_at IS NULL
                 AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             )
           ORDER BY stored.refreshed_at, stored.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(apiKeyId, limit - activeDeleted)
      .all<{ rowid: number }>();
    return activeDeleted + inactive.results.length;
  }

  async findOldestRefreshedAt(apiKeyId: string): Promise<number | null> {
    const row = await this.db
      .prepare('SELECT refreshed_at FROM responses_items WHERE api_key_id = ? ORDER BY refreshed_at LIMIT 1')
      .bind(apiKeyId)
      .first<{ refreshed_at: number }>();
    return row?.refreshed_at ?? null;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM responses_items').run();
  }
}

interface OpenAIResponsesSnapshotRow {
  id: string;
  api_key_id: string;
  item_ids_json: string;
  refreshed_at: number;
}

const toStoredOpenAIResponsesSnapshot = (row: OpenAIResponsesSnapshotRow): StoredOpenAIResponsesSnapshot => {
  return {
    id: row.id,
    apiKeyId: row.api_key_id,
    itemIds: decodeOpenAIResponsesSnapshotItemIds(row.item_ids_json, row.id, row.api_key_id),
    refreshedAt: row.refreshed_at,
  };
};

export class SqlOpenAIResponsesSnapshotsRepo implements OpenAIResponsesSnapshotsRepo {
  constructor(private readonly db: SqlDatabase) {}

  async lookup(apiKeyId: string, id: string, earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesSnapshot | null> {
    const row = await this.db
      .prepare(
        `SELECT id, api_key_id, item_ids_json, refreshed_at FROM responses_snapshots
         WHERE id = ? AND api_key_id = ? AND refreshed_at >= ?`,
      )
      .bind(id, apiKeyId, earliestVisibleCutoff)
      .first<OpenAIResponsesSnapshotRow>();
    return row === null ? null : toStoredOpenAIResponsesSnapshot(row);
  }

  async insert(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    const quantized = {
      ...snapshot,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(snapshot.refreshedAt),
    };
    await this.db
      .prepare(
        `INSERT INTO responses_snapshots (id, api_key_id, item_ids_json, refreshed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id, api_key_id) DO UPDATE SET
           item_ids_json = excluded.item_ids_json,
           refreshed_at = excluded.refreshed_at
         WHERE responses_snapshots.refreshed_at < excluded.refreshed_at`,
      )
      .bind(
        quantized.id,
        quantized.apiKeyId,
        encodeOpenAIResponsesSnapshotItemIds(quantized.itemIds),
        quantized.refreshedAt,
      )
      .run();
  }

  async deleteExpiredBatch(apiKeyId: string, now: number, limit: number): Promise<number> {
    const active = await this.db
      .prepare(
        `DELETE FROM responses_snapshots WHERE rowid IN (
           SELECT stored.rowid
           FROM api_keys
           CROSS JOIN responses_snapshots AS stored
           WHERE api_keys.id = ?
             AND api_keys.deleted_at IS NULL
             AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             AND stored.api_key_id = api_keys.id
             AND stored.refreshed_at < ? - (${EFFECTIVE_RESPONSES_RETENTION_SQL}) * 1000
           ORDER BY stored.refreshed_at, stored.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(apiKeyId, now - OPENAI_RESPONSES_REFRESH_GRANULARITY_MS, limit)
      .all<{ rowid: number }>();
    const activeDeleted = active.results.length;
    if (activeDeleted >= limit) return activeDeleted;
    const inactive = await this.db
      .prepare(
        `DELETE FROM responses_snapshots WHERE rowid IN (
           SELECT stored.rowid FROM responses_snapshots AS stored
           WHERE stored.api_key_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM api_keys
               WHERE api_keys.id = stored.api_key_id
                 AND api_keys.deleted_at IS NULL
                 AND (${EFFECTIVE_RESPONSES_RETENTION_SQL}) > 0
             )
           ORDER BY stored.refreshed_at, stored.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(apiKeyId, limit - activeDeleted)
      .all<{ rowid: number }>();
    return activeDeleted + inactive.results.length;
  }

  async findOldestRefreshedAt(apiKeyId: string): Promise<number | null> {
    const row = await this.db
      .prepare('SELECT refreshed_at FROM responses_snapshots WHERE api_key_id = ? ORDER BY refreshed_at LIMIT 1')
      .bind(apiKeyId)
      .first<{ refreshed_at: number }>();
    return row?.refreshed_at ?? null;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM responses_snapshots').run();
  }
}
