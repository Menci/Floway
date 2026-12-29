import { afterEach, describe, expect, test, vi } from 'vitest';

import { collectSpilledFiles } from '../../src/spilled-files.ts';
import {
  createOpenAIResponsesContentHasher,
  initRepo,
  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
  SqlRepo,
} from '@floway-dev/gateway-repo';
import type { ApiKey, Repo, StoredOpenAIResponsesItem } from '@floway-dev/gateway-repo';
import { createSqliteTestDb, InMemoryRepo, prepareStoredOpenAIResponsesPayload } from '@floway-dev/gateway-repo/testing';
import { createLazyText, encodeBase64, isLazyText, unspillAllLazyText } from '@floway-dev/json-shared';
import { gzipBytes, initFileStore, PackFileStore, sha256Hex } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const RETENTION_SECONDS = 24 * 60 * 60;
const DAY_MS = RETENTION_SECONDS * 1000;
const DAY_ZERO = Date.UTC(2026, 0, 1);
const atDay = (day: number, milliseconds = 0): number => DAY_ZERO + day * DAY_MS + milliseconds;
const TEST_SECRET = '11'.repeat(32);
const TEST_HASHER = createOpenAIResponsesContentHasher(TEST_SECRET);

afterEach(() => vi.useRealTimers());

const apiKey = (): ApiKey => ({
  id: 'key-a',
  userId: 1,
  name: 'State key',
  key: 'raw-state-key',
  serverSecret: '11'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
});

const saveKeyWithRetention = async (repo: Repo, retentionSeconds = RETENTION_SECONDS, overrides: Partial<ApiKey> = {}): Promise<void> => {
  const key = { ...apiKey(), ...overrides };
  await repo.apiKeys.save(key);
  await repo.clientSettings.save('key', key.id, { openaiResponsesRetentionSeconds: retentionSeconds });
};

const storedItem = (
  id: string,
  refreshedAt: number,
  content: unknown = id,
  apiKeyId = 'key-a',
): StoredOpenAIResponsesItem => {
  const item = { type: 'message', id, role: 'assistant', content };
  return {
    id,
    apiKeyId,
    payload: { item },
    itemHash: TEST_HASHER.hashValue(item),
    refreshedAt,
  };
};

const largeIncompressibleContent = () =>
  Array.from({ length: 3_500 }, (_, i) => ({ type: 'input_text', text: `${i}:${crypto.randomUUID()}` }));

const makeBase64DataUrl = (mime: string, rawBytes: number, seed: number): string => {
  const bytes = new Uint8Array(rawBytes);
  for (let i = 0; i < rawBytes; i++) bytes[i] = (i * 29 + seed) & 0xff;
  return `data:${mime};base64,${encodeBase64(bytes)}`;
};

const backends: Array<readonly [string, () => Promise<Repo>]> = [
  ['memory', async () => new InMemoryRepo()],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
];

describe.each(backends)('%s OpenAI Responses state repository', (_backend, makeRepo) => {
  test('scopes exact and content-hash reads by key and rolling cutoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atDay(4));
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    await saveKeyWithRetention(repo, 7 * RETENTION_SECONDS);
    await saveKeyWithRetention(repo, 7 * RETENTION_SECONDS, { id: 'key-b', key: 'raw-key-b', serverSecret: '22'.repeat(32) });
    const old: StoredOpenAIResponsesItem = {
      id: 'msg-old',
      apiKeyId: 'key-a',
      payload: { item: { type: 'message', role: 'user', content: 'same' } },
      itemHash: 'shared-hash',
      refreshedAt: atDay(1),
    };
    const current: StoredOpenAIResponsesItem = {
      id: 'msg-current',
      apiKeyId: 'key-a',
      payload: { item: { type: 'message', role: 'user', content: 'same' } },
      itemHash: 'shared-hash',
      refreshedAt: atDay(2),
    };
    const foreign: StoredOpenAIResponsesItem = {
      id: 'msg-foreign',
      apiKeyId: 'key-b',
      payload: { item: { type: 'message', role: 'user', content: 'same' } },
      itemHash: 'shared-hash',
      refreshedAt: atDay(2),
    };
    await repo.openaiResponsesItems.insertMany([old, current, foreign], 0);

    expect(await repo.openaiResponsesItems.lookupMany('key-a', [old.id, current.id], atDay(1, 1))).toEqual([current]);
    expect(await repo.openaiResponsesItems.lookupMany('key-b', [current.id], 0)).toEqual([]);
    expect(await repo.openaiResponsesItems.lookupManyByItemHash('key-a', [current.itemHash], 0)).toEqual([current, old]);
  });

  test('rejects a live producer-ID collision but replaces an expired row', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atDay(11, DAY_MS / 2));
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    await saveKeyWithRetention(repo);
    const original = storedItem('msg-collision', atDay(10), 'original');
    const replacement = storedItem('msg-collision', atDay(12), 'replacement');
    await repo.openaiResponsesItems.insertMany([original], 0);

    await expect(repo.openaiResponsesItems.insertMany([replacement], atDay(9))).rejects.toThrow('id collision');
    vi.setSystemTime(atDay(12, 1));
    await expect(repo.openaiResponsesItems.insertMany([replacement], atDay(10, 1))).resolves.toBeUndefined();
    expect(await repo.openaiResponsesItems.lookupMany('key-a', [original.id], atDay(10, 1))).toEqual([replacement]);
  });

  test('refreshes only active rows and never lowers their timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atDay(11, DAY_MS / 2));
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    await saveKeyWithRetention(repo);
    const item = storedItem('msg-refresh', atDay(10));
    await repo.openaiResponsesItems.insertMany([item], 0);

    await repo.openaiResponsesItems.refreshMany([item], atDay(11, 1_000), atDay(9));
    await repo.openaiResponsesItems.refreshMany([item], atDay(11, DAY_MS - 1), atDay(9));
    expect((await repo.openaiResponsesItems.lookupMany('key-a', [item.id], 0))[0]!.refreshedAt).toBe(atDay(11));
    await expect(repo.openaiResponsesItems.refreshMany([item], atDay(12), atDay(11, 1))).rejects.toThrow('disappeared');
  });

  test('deletes rows outside each key current rolling policy', async () => {
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    const now = atDay(10);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);
    const expired = storedItem('msg-expired', openaiResponsesStateCutoff(now, RETENTION_SECONDS) - 1);
    const current = storedItem('msg-current', openaiResponsesStateCutoff(now, RETENTION_SECONDS));
    await repo.openaiResponsesItems.insertMany([expired, current], 0);
    await repo.openaiResponsesSnapshots.insert({ id: 'resp-expired', apiKeyId: 'key-a', itemIds: [expired.id], refreshedAt: expired.refreshedAt });
    await repo.openaiResponsesSnapshots.insert({ id: 'resp-current', apiKeyId: 'key-a', itemIds: [current.id], refreshedAt: current.refreshedAt });
    await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });

    expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
    expect(await repo.openaiResponsesSnapshots.deleteExpiredBatch('key-a', now, 100)).toBe(1);
    expect(await repo.openaiResponsesItems.lookupMany('key-a', [expired.id, current.id], 0)).toEqual([current]);
    expect(await repo.openaiResponsesSnapshots.lookup('key-a', 'resp-expired', 0)).toBeNull();
    expect(await repo.openaiResponsesSnapshots.lookup('key-a', 'resp-current', 0)).not.toBeNull();

    await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: 0 });
    expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
    expect(await repo.openaiResponsesSnapshots.deleteExpiredBatch('key-a', now, 100)).toBe(1);
  });

  test('an old request cannot refresh a replacement payload under a reused ID', async () => {
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    const now = atDay(10, DAY_MS / 2);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);
    const original = storedItem('msg-reused', now - 2.5 * DAY_MS, 'original');
    await repo.openaiResponsesItems.insertMany([original], openaiResponsesStateCutoff(now, 2 * RETENTION_SECONDS));
    await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });
    const replacement = storedItem(original.id, now, 'replacement');
    await repo.openaiResponsesItems.insertMany([replacement], openaiResponsesStateCutoff(now, RETENTION_SECONDS));

    await expect(repo.openaiResponsesItems.refreshMany([original], now + 1, openaiResponsesStateCutoff(now, 2 * RETENTION_SECONDS)))
      .rejects.toThrow('id collision');
    expect((await repo.openaiResponsesItems.lookupMany('key-a', [original.id], 0))[0]).toEqual({
      ...replacement,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(replacement.refreshedAt),
    });
  });
});

test('SQL v3 multi-blob items adopt N blobs, lookup without FileStore reads, refresh without retiring blobs, and cascade retirement on expiration', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const img1 = makeBase64DataUrl('image/png', 30 * 1024, 11);
  const img2 = makeBase64DataUrl('image/jpeg', 30 * 1024, 22);
  const utf8Text = `Large UTF-8 "quoted"\n中文😀${'body-segment\n'.repeat(3_000)}`;
  const rawItem = {
    type: 'message',
    id: 'msg-multi-blob',
    role: 'user',
    content: [
      { type: 'input_image', image_url: img1 },
      { type: 'input_image', image_url: img2 },
      { type: 'input_text', text: utf8Text },
    ],
  };
  const itemHash = TEST_HASHER.hashValue(rawItem);
  const item: StoredOpenAIResponsesItem = {
    id: 'msg-multi-blob',
    apiKeyId: 'key-a',
    payload: { item: rawItem },
    itemHash,
    refreshedAt: now - 2.5 * DAY_MS,
  };

  await repo.openaiResponsesItems.insertMany([item], 0);

  const blobRows = (await db.prepare(
    'SELECT api_key_id, item_id, blob_index, file_key FROM responses_item_blobs ORDER BY blob_index',
  ).all<{ api_key_id: string; item_id: string; blob_index: number; file_key: string }>()).results;
  expect(blobRows).toHaveLength(3);

  const ownedSpills = (await db.prepare(
    "SELECT file_key, owner_kind, owner_key, state FROM spilled_files WHERE state = 'owned' ORDER BY owner_key",
  ).all<{ file_key: string; owner_kind: string; owner_key: string; state: string }>()).results;
  expect(ownedSpills).toHaveLength(3);
  for (let i = 0; i < 3; i++) {
    expect(ownedSpills[i]!.owner_kind).toBe('responses-item-blob');
    expect(ownedSpills[i]!.owner_key).toBe(JSON.stringify(['key-a', 'msg-multi-blob', i]));
    expect(ownedSpills[i]!.file_key).toBe(blobRows[i]!.file_key);
  }

  // Lookup by ID and by plain-string itemHash performs 0 FileStore reads and returns LazyText leaves.
  const getSpy = vi.spyOn(files, 'get');
  const byId = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-multi-blob'], 0);
  const byHash = await repo.openaiResponsesItems.lookupManyByItemHash('key-a', [itemHash], 0);
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect(byId).toHaveLength(1);
  expect(byHash).toHaveLength(1);

  const loaded = byId[0]!.payload.item as { content: Array<Record<string, unknown>> };
  expect(isLazyText(loaded.content[0]!.image_url)).toBe(true);
  expect(isLazyText(loaded.content[1]!.image_url)).toBe(true);
  expect(isLazyText(loaded.content[2]!.text)).toBe(true);

  // Refreshing a lazy item updates refreshed_at with 0 FileStore reads and keeps all 3 blobs owned.
  await repo.openaiResponsesItems.refreshMany([byId[0]!], now - 2 * DAY_MS, 0);
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect(
    (await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'owned'").first<{ count: number }>())?.count,
  ).toBe(3);

  // Loading the lazy item reproduces the original item verbatim.
  expect(await unspillAllLazyText(byId[0]!.payload, files)).toEqual(item.payload);
  expect(getSpy).toHaveBeenCalledTimes(3);

  // Expiration cascades through responses_item_blobs and retires all 3 blobs for collection.
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });
  expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
  expect(
    (await db.prepare('SELECT COUNT(*) AS count FROM responses_item_blobs').first<{ count: number }>())?.count,
  ).toBe(0);
  const retired = (await db.prepare(
    "SELECT file_key, state FROM spilled_files WHERE state = 'retired'",
  ).all<{ file_key: string; state: string }>()).results;
  expect(retired).toHaveLength(3);

  await collectSpilledFiles(now);
  for (const row of blobRows) {
    expect(await files.get(row.file_key)).toBeNull();
  }
  expect(
    (await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>())?.count,
  ).toBe(0);
});

test('SQL overwriting an expired v3 blob-bearing item fires responses_items_replace_blobs, retires old blobs, and adopts replacement blobs', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const oldImg = makeBase64DataUrl('image/png', 30 * 1024, 3);
  const oldItem = storedItem('msg-v3-overwrite', atDay(1), [{ type: 'input_image', image_url: oldImg }]);
  await repo.openaiResponsesItems.insertMany([oldItem], 0);

  const oldBlobs = (await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE item_id = 'msg-v3-overwrite'",
  ).all<{ file_key: string }>()).results;
  expect(oldBlobs).toHaveLength(1);
  const oldBlobKey = oldBlobs[0]!.file_key;

  const newImg1 = makeBase64DataUrl('image/png', 30 * 1024, 41);
  const newImg2 = makeBase64DataUrl('image/jpeg', 30 * 1024, 59);
  const replacementItem = storedItem('msg-v3-overwrite', now, [
    { type: 'input_image', image_url: newImg1 },
    { type: 'input_image', image_url: newImg2 },
  ]);
  await repo.openaiResponsesItems.insertMany([replacementItem], atDay(5));

  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(oldBlobKey).first<{ state: string }>())?.state)
    .toBe('retired');

  const newBlobs = (await db.prepare(
    "SELECT blob_index, file_key FROM responses_item_blobs WHERE item_id = 'msg-v3-overwrite' ORDER BY blob_index",
  ).all<{ blob_index: number; file_key: string }>()).results;
  expect(newBlobs).toHaveLength(2);
  for (const blob of newBlobs) {
    expect(blob.file_key).not.toBe(oldBlobKey);
    expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(blob.file_key).first<{ state: string }>())?.state)
      .toBe('owned');
  }

  const restored = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v3-overwrite'], atDay(5));
  expect(restored).toHaveLength(1);
  expect(await unspillAllLazyText(restored[0]!.payload, files)).toEqual(replacementItem.payload);

  await collectSpilledFiles(now);
  expect(await files.get(oldBlobKey)).toBeNull();
  for (const blob of newBlobs) {
    expect(await files.get(blob.file_key)).not.toBeNull();
  }
});

test('SQL ignores legacy pre-v3 (v1/v2) rows on lookup, overwrites them cleanly on conflict while retiring legacy files and blobs, and sweeps expired rows', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const seedLegacyFileRow = async (
    id: string,
    version: 1 | 2,
    refreshedAt: number,
    fileKey: string,
    blobKey?: string,
  ): Promise<void> => {
    const gz = await gzipBytes(new TextEncoder().encode(JSON.stringify({ item: { type: 'message', id, role: 'user', content: 'legacy' } })));
    const hash = await sha256Hex(gz);
    await files.put(fileKey, gz);
    await db.prepare(
      `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
       VALUES (?, 'responses-item', json_array('key-a', ?), 'staged', ?)`,
    ).bind(fileKey, id, now + 60_000).run();
    const legacyDescriptor = JSON.stringify({
      version,
      storage: 'file',
      encoding: 'gzip',
      sha256: hash,
      byteLength: gz.byteLength,
    });
    await db.prepare(
      `INSERT INTO responses_items (id, api_key_id, payload_json, item_hash, payload_hash, payload_file_key, refreshed_at)
       VALUES (?, 'key-a', ?, 'legacy-item-hash', 'legacy-payload-hash', ?, ?)`,
    ).bind(id, legacyDescriptor, fileKey, quantizeOpenAIResponsesRefreshedAt(refreshedAt)).run();
    if (blobKey !== undefined) {
      await files.put(blobKey, new Uint8Array([1, 2, 3]));
      await db.prepare(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         VALUES (?, 'responses-item-blob', json_array('key-a', ?, 0), 'staged', ?)`,
      ).bind(blobKey, id, now + 60_000).run();
      await db.prepare(
        `INSERT INTO responses_item_blobs (api_key_id, item_id, blob_index, file_key)
         VALUES ('key-a', ?, 0, ?)`,
      ).bind(id, blobKey).run();
    }
  };

  const overwrittenLegacyKey = 'responses-items/v2/objects/legacy-overwrite.gz';
  const overwrittenLegacyBlobKey = 'responses-items/v2/blobs/legacy-overwrite.bin';
  const expiredLegacyKey = 'responses-items/v1/objects/legacy-expired.gz';
  await seedLegacyFileRow('msg-v2-overwrite', 2, now, overwrittenLegacyKey, overwrittenLegacyBlobKey);
  await seedLegacyFileRow('msg-v1-expired', 1, now - 2.5 * DAY_MS, expiredLegacyKey);

  // Non-v3 rows are invisible to lookupMany / lookupManyByItemHash even while unexpired.
  expect(await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v2-overwrite', 'msg-v1-expired'], 0)).toEqual([]);
  expect(await repo.openaiResponsesItems.lookupManyByItemHash('key-a', ['legacy-item-hash'], 0)).toEqual([]);

  // Overwriting an active non-v3 row with a v3 item succeeds cleanly, retires its files/blobs, and adopts v3 blobs.
  const img = makeBase64DataUrl('image/png', 30 * 1024, 7);
  const v3Replacement = storedItem('msg-v2-overwrite', now, [{ type: 'input_image', image_url: img }]);
  await repo.openaiResponsesItems.insertMany([v3Replacement], 0);

  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(overwrittenLegacyKey).first<{ state: string }>())?.state)
    .toBe('retired');
  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(overwrittenLegacyBlobKey).first<{ state: string }>())?.state)
    .toBe('retired');
  const adoptedBlobs = (await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE item_id = 'msg-v2-overwrite'",
  ).all<{ file_key: string }>()).results;
  expect(adoptedBlobs).toHaveLength(1);
  expect(adoptedBlobs[0]!.file_key).not.toBe(overwrittenLegacyBlobKey);
  const restored = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v2-overwrite'], 0);
  expect(restored).toHaveLength(1);
  expect(await unspillAllLazyText(restored[0]!.payload, files)).toEqual(v3Replacement.payload);

  // Expired non-v3 rows are still swept by deleteExpiredBatch and their files retired.
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });
  expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(expiredLegacyKey).first<{ state: string }>())?.state)
    .toBe('retired');
  await collectSpilledFiles(now);
  expect(await files.get(overwrittenLegacyKey)).toBeNull();
  expect(await files.get(overwrittenLegacyBlobKey)).toBeNull();
  expect(await files.get(expiredLegacyKey)).toBeNull();
});

test('SQL skeleton spill ownership is first-class and the shared collector reclaims retired skeleton files', async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);
  const item = storedItem('msg-spilled', now - 2.5 * DAY_MS, largeIncompressibleContent());
  await repo.openaiResponsesItems.insertMany([item], 0);
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });

  const owned = await db.prepare(
    "SELECT file_key, owner_kind, owner_key, state FROM spilled_files WHERE state = 'owned'",
  ).first<{ file_key: string; owner_kind: string; owner_key: string; state: string }>();
  if (owned === null) throw new Error('spill was not adopted');
  expect(owned.owner_kind).toBe('responses-item');
  expect(owned.owner_key).toBe(JSON.stringify([item.apiKeyId, item.id]));
  expect(await files.get(owned.file_key)).not.toBeNull();
  expect((await db.prepare('SELECT payload_json FROM responses_items WHERE id = ?').bind(item.id).first<{ payload_json: string }>())?.payload_json)
    .not.toContain(owned.file_key);

  expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(owned.file_key).first<{ state: string }>())?.state)
    .toBe('retired');
  await collectSpilledFiles(now);
  expect(await files.get(owned.file_key)).toBeNull();
  expect(await db.prepare('SELECT file_key FROM spilled_files WHERE file_key = ?').bind(owned.file_key).first()).toBeNull();
});

test('SQL hydration retries with every current item identity column after a replacement race', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(atDay(11));
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  const files = new MemoryFileStore();
  initFileStore(files);
  await saveKeyWithRetention(repo);
  const original = storedItem('msg-hydration-race', atDay(10), largeIncompressibleContent());
  const replacement = storedItem(original.id, atDay(11), 'replacement');
  await repo.openaiResponsesItems.insertMany([original], 0);
  const prepared = await prepareStoredOpenAIResponsesPayload(replacement.id, replacement.apiKeyId, replacement.payload, TEST_SECRET, files);
  if (prepared.file !== null) throw new Error('replacement payload unexpectedly spilled');
  const payloadHash = TEST_HASHER.hashValue(replacement.payload);
  vi.spyOn(files, 'get').mockImplementationOnce(async () => {
    await db.prepare(
      `UPDATE responses_items
       SET payload_json = ?, item_hash = ?, payload_hash = ?, payload_file_key = NULL, refreshed_at = ?
       WHERE id = ? AND api_key_id = ?`,
    ).bind(
      prepared.payloadJson,
      replacement.itemHash,
      payloadHash,
      replacement.refreshedAt,
      replacement.id,
      replacement.apiKeyId,
    ).run();
    return null;
  });

  expect(await repo.openaiResponsesItems.lookupMany(replacement.apiKeyId, [replacement.id], 0)).toEqual([replacement]);
});

test('SQL stream-copies PackFileStore slices sequentially into standalone persistent blobs and reclaims staged pack files', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const imgBytes1 = new Uint8Array(40 * 1024).map((_, i) => (i * 13 + 7) & 0xff);
  const imgBytes2 = new Uint8Array(40 * 1024).map((_, i) => (i * 19 + 3) & 0xff);
  const packKey = 'inbound-json-blobs/v1/key-a/req-1.pack';
  const packStore = new PackFileStore({
    underlying: files,
    virtualKeyPrefix: 'inbound-json-blobs/v1/virtual/req-1/',
    allocatePackFileKey: async () => {
      await repo.spilledFiles.stageInboundBlob(packKey, 'key-a', 'req-1', now + 60_000);
      return packKey;
    },
  });

  const makePackSliceLeaf = async (virtualKey: string, rawBytes: Uint8Array) => {
    await packStore.put(virtualKey, rawBytes);
    const b64 = encodeBase64(rawBytes);
    const b64Bytes = new TextEncoder().encode(b64);
    const hasher = TEST_HASHER.createBlobTextHasher();
    hasher.updateBytes(b64Bytes);
    const lazy = createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      {
        kind: 'blob',
        blob: {
          fileKey: virtualKey,
          encoding: 'base64-binary',
          rawByteLength: rawBytes.byteLength,
          textByteLength: b64Bytes.byteLength,
          jsonEscapedByteLength: b64Bytes.byteLength,
          sha256: await sha256Hex(rawBytes),
          textHash: hasher.digest(),
        },
      },
    ]);
    return { lazy, flat: `data:image/png;base64,${b64}` };
  };

  const slice1 = await makePackSliceLeaf('inbound-json-blobs/v1/virtual/req-1/0.bin', imgBytes1);
  const slice2 = await makePackSliceLeaf('inbound-json-blobs/v1/virtual/req-1/1.bin', imgBytes2);
  expect(await packStore.commit()).toBe(packKey);

  const getSpy = vi.spyOn(files, 'get');
  const getStreamSpy = vi.spyOn(files, 'getStream');
  const putStreamSpy = vi.spyOn(files, 'putStream');

  const itemPayload = {
    item: {
      type: 'message',
      id: 'msg-pack-1',
      role: 'user',
      content: [
        { type: 'input_image', image_url: slice1.lazy },
        { type: 'input_image', image_url: slice2.lazy },
      ],
    },
  };
  await repo.openaiResponsesItems.insertMany([{
    id: 'msg-pack-1',
    apiKeyId: 'key-a',
    payload: itemPayload,
    itemHash: TEST_HASHER.hashValue(itemPayload.item),
    refreshedAt: now,
  }], 0, packStore);

  // Copies stream sequentially through PackFileStore: 0 get(), 1 underlying getStream() for both slices, 2 putStream().
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect(getStreamSpy).toHaveBeenCalledTimes(1);
  expect(putStreamSpy).toHaveBeenCalledTimes(2);

  // Request teardown closes the overlay and deletes the temporary pack while persistent copies stay intact.
  await packStore.close();
  const token = 'claim-req-1';
  expect(await repo.spilledFiles.claimStagedInboundBlob(token, packKey, now)).toBe(true);
  await files.deleteKeys([packKey]);
  await repo.spilledFiles.acknowledge(token);
  expect(await files.get(packKey)).toBeNull();

  const loaded = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-pack-1'], 0);
  expect(await unspillAllLazyText(loaded[0]!.payload, files)).toEqual({
    item: {
      type: 'message',
      id: 'msg-pack-1',
      role: 'user',
      content: [
        { type: 'input_image', image_url: slice1.flat },
        { type: 'input_image', image_url: slice2.flat },
      ],
    },
  });

  // Orphaned pack left behind by a crashed request is swept after its grace window.
  const orphanKey = 'inbound-json-blobs/v1/key-a/req-orphan.pack';
  await files.put(orphanKey, imgBytes1);
  await repo.spilledFiles.stageInboundBlob(orphanKey, 'key-a', 'req-orphan', now + 60_000);
  await collectSpilledFiles(now + 120_000);
  expect(await files.get(orphanKey)).toBeNull();
  expect(await db.prepare('SELECT file_key FROM spilled_files WHERE file_key = ?').bind(orphanKey).first()).toBeNull();
});

test('SQL insertMany and refreshMany verify v3 metadata without reading spilled skeleton files and reject conflicting duplicates atomically', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  vi.useFakeTimers();
  vi.setSystemTime(atDay(10, DAY_MS / 2));
  await saveKeyWithRetention(repo, 7 * RETENTION_SECONDS);

  const spilled = storedItem('msg-meta-only', atDay(10), largeIncompressibleContent());
  await repo.openaiResponsesItems.insertMany([spilled], atDay(8));
  const rowAfterInsert = await db.prepare(
    'SELECT payload_file_key, refreshed_at FROM responses_items WHERE id = ?',
  ).bind(spilled.id).first<{ payload_file_key: string | null; refreshed_at: number }>();
  expect(rowAfterInsert?.payload_file_key).not.toBeNull();
  expect(rowAfterInsert?.refreshed_at).toBe(atDay(10));

  const getSpy = vi.spyOn(files, 'get');
  const prepareSpy = vi.spyOn(db, 'prepare');

  // Re-inserting an identical already-persisted item touches neither FileStore nor a second post-insert SELECT.
  await repo.openaiResponsesItems.insertMany([spilled], atDay(8));
  expect(getSpy).toHaveBeenCalledTimes(0);
  const itemMetadataSelects = prepareSpy.mock.calls
    .map(([sql]) => sql)
    .filter(sql => sql.includes('FROM responses_items'));
  expect(itemMetadataSelects).toHaveLength(1);
  const selectClause = itemMetadataSelects[0]!.split('FROM')[0]!;
  expect(selectClause).not.toContain('payload_json');
  expect(selectClause).not.toContain('payload_file_key');

  // Re-inserting with a newer day refreshes refreshed_at without re-reading the skeleton file.
  await repo.openaiResponsesItems.insertMany([{ ...spilled, refreshedAt: atDay(11) }], atDay(8));
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect((await db.prepare('SELECT refreshed_at FROM responses_items WHERE id = ?').bind(spilled.id).first<{ refreshed_at: number }>())?.refreshed_at)
    .toBe(atDay(11));

  // Explicit refreshMany advances refreshed_at with 0 FileStore reads.
  await repo.openaiResponsesItems.refreshMany([spilled], atDay(12), atDay(8));
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect((await db.prepare('SELECT refreshed_at FROM responses_items WHERE id = ?').bind(spilled.id).first<{ refreshed_at: number }>())?.refreshed_at)
    .toBe(atDay(12));

  // Conflicting payloads still reject on insertMany and on duplicate refreshMany without advancing refreshed_at.
  const conflicting = storedItem(spilled.id, atDay(13), 'conflicting');
  await expect(repo.openaiResponsesItems.insertMany([conflicting], atDay(8))).rejects.toThrow('id collision');
  await expect(repo.openaiResponsesItems.refreshMany([spilled, conflicting], atDay(13), atDay(8))).rejects.toThrow('id collision');
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect((await db.prepare('SELECT refreshed_at FROM responses_items WHERE id = ?').bind(spilled.id).first<{ refreshed_at: number }>())?.refreshed_at)
    .toBe(atDay(12));
});
