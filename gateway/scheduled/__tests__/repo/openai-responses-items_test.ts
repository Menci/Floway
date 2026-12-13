import { afterEach, describe, expect, test, vi } from 'vitest';

import { collectSpilledFiles } from '../../src/spilled-files.ts';
import {
  gzipBytes,
  hashOpenAIResponsesJson,
  initRepo,
  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
  SPILLED_FILE_STAGE_GRACE_MS,
  SqlRepo,
} from '@floway-dev/gateway-repo';
import type { ApiKey, Repo, StoredOpenAIResponsesItem } from '@floway-dev/gateway-repo';
import {
  createSqliteTestDb,
  InMemoryRepo,
  parseStoredOpenAIResponsesPayload,
  prepareStoredOpenAIResponsesPayload,
} from '@floway-dev/gateway-repo/testing';
import { initFileStore, sha256Hex } from '@floway-dev/platform';
import {
  createLazyText,
  encodeBase64,
  isLazyText,
  materializeLazyTextInValue,
} from '@floway-dev/protocols/common';
import { MemoryFileStore } from '@floway-dev/test-utils';
import { deriveUpstreamResponsesPrefixHashKey } from '@floway-dev/upstream';

const RETENTION_SECONDS = 24 * 60 * 60;
const DAY_MS = RETENTION_SECONDS * 1000;
const DAY_ZERO = Date.UTC(2026, 0, 1);
const atDay = (day: number, milliseconds = 0): number => DAY_ZERO + day * DAY_MS + milliseconds;
const TEST_POLY_KEY = deriveUpstreamResponsesPrefixHashKey('responses-items-test-secret');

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
    itemHash: hashOpenAIResponsesJson(item, TEST_POLY_KEY),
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
    await repo.openaiResponsesItems.insertMany([old, current, foreign], 0, TEST_POLY_KEY);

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
    await repo.openaiResponsesItems.insertMany([original], 0, TEST_POLY_KEY);

    await expect(repo.openaiResponsesItems.insertMany([replacement], atDay(9), TEST_POLY_KEY)).rejects.toThrow('id collision');
    vi.setSystemTime(atDay(12, 1));
    await expect(repo.openaiResponsesItems.insertMany([replacement], atDay(10, 1), TEST_POLY_KEY)).resolves.toBeUndefined();
    expect(await repo.openaiResponsesItems.lookupMany('key-a', [original.id], atDay(10, 1))).toEqual([replacement]);
  });

  test('refreshes only active rows and never lowers their timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atDay(11, DAY_MS / 2));
    initFileStore(new MemoryFileStore());
    const repo = await makeRepo();
    await saveKeyWithRetention(repo);
    const item = storedItem('msg-refresh', atDay(10));
    await repo.openaiResponsesItems.insertMany([item], 0, TEST_POLY_KEY);

    await repo.openaiResponsesItems.refreshMany([item], atDay(11, 1_000), atDay(9), TEST_POLY_KEY);
    await repo.openaiResponsesItems.refreshMany([item], atDay(11, DAY_MS - 1), atDay(9), TEST_POLY_KEY);
    expect((await repo.openaiResponsesItems.lookupMany('key-a', [item.id], 0))[0]!.refreshedAt).toBe(atDay(11));
    await expect(repo.openaiResponsesItems.refreshMany([item], atDay(12), atDay(11, 1), TEST_POLY_KEY)).rejects.toThrow('disappeared');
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
    await repo.openaiResponsesItems.insertMany([expired, current], 0, TEST_POLY_KEY);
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
    await repo.openaiResponsesItems.insertMany([original], openaiResponsesStateCutoff(now, 2 * RETENTION_SECONDS), TEST_POLY_KEY);
    await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });
    const replacement = storedItem(original.id, now, 'replacement');
    await repo.openaiResponsesItems.insertMany([replacement], openaiResponsesStateCutoff(now, RETENTION_SECONDS), TEST_POLY_KEY);

    await expect(repo.openaiResponsesItems.refreshMany([original], now + 1, openaiResponsesStateCutoff(now, 2 * RETENTION_SECONDS), TEST_POLY_KEY))
      .rejects.toThrow('id collision');
    expect((await repo.openaiResponsesItems.lookupMany('key-a', [original.id], 0))[0]).toEqual({
      ...replacement,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(replacement.refreshedAt),
    });
  });
});

test('SQL v2 multi-blob items adopt N blobs, lookup without FileStore reads, refresh without retiring blobs, and cascade retirement on expiration', async () => {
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
  const itemHash = hashOpenAIResponsesJson(rawItem, TEST_POLY_KEY);
  const item: StoredOpenAIResponsesItem = {
    id: 'msg-multi-blob',
    apiKeyId: 'key-a',
    payload: { item: rawItem },
    itemHash,
    refreshedAt: now - 2.5 * DAY_MS,
  };

  await repo.openaiResponsesItems.insertMany([item], 0, TEST_POLY_KEY);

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
  await repo.openaiResponsesItems.refreshMany([byId[0]!], now - 2 * DAY_MS, 0, TEST_POLY_KEY);
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect(
    (await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'owned'").first<{ count: number }>())?.count,
  ).toBe(3);

  // Materializing the loaded lazy item reproduces the original item verbatim.
  expect(await materializeLazyTextInValue(byId[0]!.payload, files)).toEqual(item.payload);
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

test('SQL overwriting an expired v2 blob-bearing item fires responses_items_replace_blobs, retires old blobs, and adopts replacement blobs', async () => {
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
  const oldItem = storedItem('msg-v2-overwrite', atDay(1), [{ type: 'input_image', image_url: oldImg }]);
  await repo.openaiResponsesItems.insertMany([oldItem], 0, TEST_POLY_KEY);

  const oldBlobs = (await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE item_id = 'msg-v2-overwrite'",
  ).all<{ file_key: string }>()).results;
  expect(oldBlobs).toHaveLength(1);
  const oldBlobKey = oldBlobs[0]!.file_key;

  const newImg1 = makeBase64DataUrl('image/png', 30 * 1024, 41);
  const newImg2 = makeBase64DataUrl('image/jpeg', 30 * 1024, 59);
  const replacementItem = storedItem('msg-v2-overwrite', now, [
    { type: 'input_image', image_url: newImg1 },
    { type: 'input_image', image_url: newImg2 },
  ]);
  await repo.openaiResponsesItems.insertMany([replacementItem], atDay(5), TEST_POLY_KEY);

  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(oldBlobKey).first<{ state: string }>())?.state)
    .toBe('retired');

  const newBlobs = (await db.prepare(
    "SELECT blob_index, file_key FROM responses_item_blobs WHERE item_id = 'msg-v2-overwrite' ORDER BY blob_index",
  ).all<{ blob_index: number; file_key: string }>()).results;
  expect(newBlobs).toHaveLength(2);
  for (const blob of newBlobs) {
    expect(blob.file_key).not.toBe(oldBlobKey);
    expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(blob.file_key).first<{ state: string }>())?.state)
      .toBe('owned');
  }

  const restored = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v2-overwrite'], atDay(5));
  expect(restored).toHaveLength(1);
  expect(await materializeLazyTextInValue(restored[0]!.payload, files)).toEqual(replacementItem.payload);

  await collectSpilledFiles(now);
  expect(await files.get(oldBlobKey)).toBeNull();
  for (const blob of newBlobs) {
    expect(await files.get(blob.file_key)).not.toBeNull();
  }
});

test('SQL ignores legacy v1 rows on lookup, overwrites them cleanly on conflict while retiring v1 files, and sweeps expired v1 rows', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const seedV1FileRow = async (id: string, refreshedAt: number, fileKey: string): Promise<void> => {
    const gz = await gzipBytes(new TextEncoder().encode(JSON.stringify({ item: { type: 'message', id, role: 'user', content: 'legacy' } })));
    const hash = await sha256Hex(gz);
    await files.put(fileKey, gz);
    await db.prepare(
      `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
       VALUES (?, 'responses-item', json_array('key-a', ?), 'staged', ?)`,
    ).bind(fileKey, id, now + 60_000).run();
    const v1Descriptor = JSON.stringify({
      version: 1,
      storage: 'file',
      encoding: 'gzip',
      sha256: hash,
      byteLength: gz.byteLength,
    });
    await db.prepare(
      `INSERT INTO responses_items (id, api_key_id, payload_json, item_hash, payload_hash, payload_file_key, refreshed_at)
       VALUES (?, 'key-a', ?, 'legacy-item-hash', 'legacy-payload-hash', ?, ?)`,
    ).bind(id, v1Descriptor, fileKey, quantizeOpenAIResponsesRefreshedAt(refreshedAt)).run();
  };

  const overwrittenV1Key = 'responses-items/v2/objects/legacy-overwrite.gz';
  const expiredV1Key = 'responses-items/v2/objects/legacy-expired.gz';
  await seedV1FileRow('msg-v1-overwrite', now, overwrittenV1Key);
  await seedV1FileRow('msg-v1-expired', now - 2.5 * DAY_MS, expiredV1Key);

  // v1 rows are invisible to lookupMany / lookupManyByItemHash even while unexpired.
  expect(await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v1-overwrite', 'msg-v1-expired'], 0)).toEqual([]);
  expect(await repo.openaiResponsesItems.lookupManyByItemHash('key-a', ['legacy-item-hash'], 0)).toEqual([]);

  // Overwriting an active v1 row with a v2 item succeeds cleanly, retires the v1 file, and adopts v2 blobs.
  const img = makeBase64DataUrl('image/png', 30 * 1024, 7);
  const v2Replacement = storedItem('msg-v1-overwrite', now, [{ type: 'input_image', image_url: img }]);
  await repo.openaiResponsesItems.insertMany([v2Replacement], 0, TEST_POLY_KEY);

  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(overwrittenV1Key).first<{ state: string }>())?.state)
    .toBe('retired');
  expect((await db.prepare("SELECT COUNT(*) AS count FROM responses_item_blobs WHERE item_id = 'msg-v1-overwrite'").first<{ count: number }>())?.count)
    .toBe(1);
  const restored = await repo.openaiResponsesItems.lookupMany('key-a', ['msg-v1-overwrite'], 0);
  expect(restored).toHaveLength(1);
  expect(await materializeLazyTextInValue(restored[0]!.payload, files)).toEqual(v2Replacement.payload);

  // Expired v1 rows are still swept by deleteExpiredBatch and their v1 files retired.
  await repo.clientSettings.save('key', 'key-a', { openaiResponsesRetentionSeconds: RETENTION_SECONDS });
  expect(await repo.openaiResponsesItems.deleteExpiredBatch('key-a', now, 100)).toBe(1);
  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(expiredV1Key).first<{ state: string }>())?.state)
    .toBe('retired');
  await collectSpilledFiles(now);
  expect(await files.get(overwrittenV1Key)).toBeNull();
  expect(await files.get(expiredV1Key)).toBeNull();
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
  await repo.openaiResponsesItems.insertMany([item], 0, TEST_POLY_KEY);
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
  await repo.openaiResponsesItems.insertMany([original], 0, TEST_POLY_KEY);
  const prepared = await prepareStoredOpenAIResponsesPayload(replacement.id, replacement.apiKeyId, replacement.payload, TEST_POLY_KEY, files);
  if (prepared.file !== null) throw new Error('replacement payload unexpectedly spilled');
  const payloadHash = hashOpenAIResponsesJson(replacement.payload, TEST_POLY_KEY);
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

test('SQL adopts an inbound-staged blob zero-copy on first item, copies on second reference, and collects crashed inbound orphans via GC', async () => {
  const db = await createSqliteTestDb();
  const files = new MemoryFileStore();
  const repo = new SqlRepo(db, files);
  initRepo(repo);
  initFileStore(files);
  const now = atDay(10, DAY_MS / 2);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS);

  const text = `Inbound blob content\n${'segment-line\n'.repeat(3_000)}`;
  const bytes = new TextEncoder().encode(text);
  const seedPrepared = await prepareStoredOpenAIResponsesPayload(
    'seed-item',
    'key-a',
    { item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
    TEST_POLY_KEY,
    new MemoryFileStore(),
  );
  const seedParsed = await parseStoredOpenAIResponsesPayload(
    'seed-item',
    seedPrepared.payloadJson,
    seedPrepared.file?.key ?? null,
    new MemoryFileStore(),
  );
  const seedContent = (seedParsed?.item as { content?: Array<{ type: string; text: unknown }> } | undefined)?.content;
  const seedLazy = seedContent?.[0]?.text;
  if (!isLazyText(seedLazy) || seedLazy.chunks[0]?.kind !== 'blob') {
    throw new Error('Expected seed payload to spill into a blob chunk');
  }

  const stagedKey = 'responses-items/v2/blobs/test-key/inbound/zero-copy-1.txt';
  await repo.spilledFiles.stageInboundBlob(stagedKey, 'key-a', 'req-1', 0, now + SPILLED_FILE_STAGE_GRACE_MS);
  await files.put(stagedKey, bytes);

  const orphanKey = 'responses-items/v2/blobs/test-key/inbound/crashed-orphan.txt';
  await repo.spilledFiles.stageInboundBlob(orphanKey, 'key-a', 'req-crash', 0, now + SPILLED_FILE_STAGE_GRACE_MS);
  await files.put(orphanKey, new TextEncoder().encode('orphan'));

  const lazy = createLazyText([{
    kind: 'blob',
    blob: {
      ...seedLazy.chunks[0].blob,
      fileKey: stagedKey,
    },
  }]);

  const putSpy = vi.spyOn(files, 'put');
  const getSpy = vi.spyOn(files, 'get');

  // First item adopts `stagedKey` zero-copy with 0 FileStore reads and 0 FileStore writes.
  const firstItem = storedItem('msg-adopt-1', now, [{ type: 'input_text', text: lazy }]);
  await repo.openaiResponsesItems.insertMany([firstItem], 0, TEST_POLY_KEY);
  expect(putSpy).toHaveBeenCalledTimes(0);
  expect(getSpy).toHaveBeenCalledTimes(0);

  const firstRow = await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE item_id = 'msg-adopt-1'",
  ).first<{ file_key: string }>();
  expect(firstRow?.file_key).toBe(stagedKey);

  // Second item referencing the same already-adopted LazyText copies cleanly to a fresh owned key.
  const secondItem = storedItem('msg-adopt-2', now, [{ type: 'input_text', text: lazy }]);
  await repo.openaiResponsesItems.insertMany([secondItem], 0, TEST_POLY_KEY);
  expect(getSpy).toHaveBeenCalledTimes(1);
  expect(putSpy).toHaveBeenCalledTimes(1);

  const secondRow = await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE item_id = 'msg-adopt-2'",
  ).first<{ file_key: string }>();
  expect(secondRow?.file_key).toBeDefined();
  expect(secondRow?.file_key).not.toBe(stagedKey);

  // Crash-recovery GC sweep reclaims abandoned inbound-json-blob rows after the stage grace window.
  await collectSpilledFiles(now + SPILLED_FILE_STAGE_GRACE_MS);
  expect(await files.get(orphanKey)).toBeNull();
  expect(await db.prepare('SELECT file_key FROM spilled_files WHERE file_key = ?').bind(orphanKey).first()).toBeNull();
  expect(await files.get(stagedKey)).not.toBeNull();

  // Cross-tenant isolation: an inbound blob staged under `key-a` is NOT zero-copy adopted
  // by `insertMany` under `key-b`; `key-b` copies to its own owned key while `key-a`'s row stays staged.
  await saveKeyWithRetention(repo, 2 * RETENTION_SECONDS, {
    id: 'key-b',
    key: 'raw-state-key-b',
    serverSecret: '22'.repeat(32),
  });
  const crossTenantKey = 'responses-items/v2/blobs/test-key/inbound/cross-tenant.txt';
  await repo.spilledFiles.stageInboundBlob(crossTenantKey, 'key-a', 'req-cross', 0, now + 2 * SPILLED_FILE_STAGE_GRACE_MS);
  await files.put(crossTenantKey, bytes);
  const crossLazy = createLazyText([{
    kind: 'blob',
    blob: {
      ...seedLazy.chunks[0].blob,
      fileKey: crossTenantKey,
    },
  }]);
  putSpy.mockClear();
  getSpy.mockClear();
  const keyBItem: StoredOpenAIResponsesItem = {
    ...storedItem('msg-key-b', now, [{ type: 'input_text', text: crossLazy }]),
    apiKeyId: 'key-b',
  };
  await repo.openaiResponsesItems.insertMany([keyBItem], 0, TEST_POLY_KEY);
  expect(getSpy).toHaveBeenCalledTimes(1);
  expect(putSpy).toHaveBeenCalledTimes(1);
  const keyBRow = await db.prepare(
    "SELECT file_key FROM responses_item_blobs WHERE api_key_id = 'key-b' AND item_id = 'msg-key-b'",
  ).first<{ file_key: string }>();
  expect(keyBRow?.file_key).toBeDefined();
  expect(keyBRow?.file_key).not.toBe(crossTenantKey);
  const keyASpillRow = await db.prepare(
    'SELECT owner_kind, state FROM spilled_files WHERE file_key = ?',
  ).bind(crossTenantKey).first<{ owner_kind: string; state: string }>();
  expect(keyASpillRow).toEqual({ owner_kind: 'inbound-json-blob', state: 'staged' });
});
