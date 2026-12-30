import { afterEach, expect, test, vi } from 'vitest';

import { runScheduledMaintenance } from '../src/index.ts';
import { sweepUpstreamResponsesState } from '../src/upstream-responses-state.ts';
import type { DumpWriteRecord } from '@floway-dev/gateway-contracts';
import { FileDumpStore, initDumpStore } from '@floway-dev/gateway-dump';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import type { ApiKey } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { initFileStore, initImageCacheStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const apiKey = (id: string, now: number, secretDigit: number): ApiKey => ({
  id,
  userId: 1,
  name: `Sweep ${id}`,
  key: `raw-${id}`,
  serverSecret: String(secretDigit).repeat(64),
  createdAt: new Date(now).toISOString(),
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
});

const fileBackedDumpRecord = (id: string, completedAt: number): DumpWriteRecord => ({
  meta: {
    id,
    startedAt: completedAt - 1,
    completedAt,
    method: 'POST',
    path: '/v1/responses',
    status: 200,
    upstream: null,
    model: 'gpt-test',
    inputTokens: null,
    outputTokens: null,
    requestBytes: 1,
    responseBytes: 1,
    durationMs: 1,
    error: null,
  },
  request: {
    method: 'POST',
    path: '/v1/responses',
    headers: [],
    body: { kind: 'bytes', bytes: new Uint8Array([1]) },
  },
  response: { status: 200, headers: [], body: { type: 'bytes', body: new Uint8Array([2]) } },
});

test('scheduled maintenance isolates the shared expiration driver from later collectors', async () => {
  const { repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  initFileStore(new MemoryFileStore());
  let imageSwept = false;
  initImageCacheStore({
    async get() { return null; },
    async put() {},
    async sweepExpired() { imageSwept = true; },
  });
  vi.spyOn(repo.expirationSweeps, 'claim').mockRejectedValue(new Error('expiration queue failed'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await runScheduledMaintenance('TEST', () => {});
  } finally {
    error.mockRestore();
  }

  expect(imageSwept).toBe(true);
});

test('scheduled maintenance removes ended sessions, in the one instance that holds the claim', async () => {
  const { repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  initFileStore(new MemoryFileStore());
  initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
  await repo.sessions.create(1, new Date(Date.now() - 1).toISOString());
  const sweep = vi.spyOn(repo.sessions, 'deleteExpired');

  expect(await repo.scheduledMaintenance.tryClaim('another-instance', Date.now(), 0)).toBe(true);
  await runScheduledMaintenance('TEST', () => {});
  expect(sweep).not.toHaveBeenCalled();

  await repo.scheduledMaintenance.release('another-instance');
  await runScheduledMaintenance('TEST', () => {});
  expect(await sweep.mock.results[0]!.value).toBe(1);
});

test('one maintenance tick collects every file retired by its four dump units', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
  const dumps = new FileDumpStore(db, files);
  initDumpStore(dumps);

  for (let keyIndex = 0; keyIndex < 4; keyIndex += 1) {
    const keyId = `key-${keyIndex}`;
    await repo.apiKeys.save(apiKey(keyId, now, keyIndex + 1));
    for (let rowIndex = 0; rowIndex < 50; rowIndex += 1) {
      await dumps.put(keyId, fileBackedDumpRecord(`dump-${keyIndex}-${rowIndex}`, now - 3600_001));
    }
  }
  const { results: ownedFiles } = await db.prepare('SELECT file_key FROM spilled_files ORDER BY file_key')
    .all<{ file_key: string }>();
  expect(ownedFiles).toHaveLength(400);

  await runScheduledMaintenance('TEST', () => {});

  expect(await db.prepare('SELECT COUNT(*) AS count FROM dump_records').first<{ count: number }>()).toEqual({ count: 0 });
  expect(await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>()).toEqual({ count: 0 });
  expect(await Promise.all(ownedFiles.map(row => files.get(row.file_key))))
    .toEqual(Array.from({ length: 400 }, () => null));
});

test('scheduled maintenance lease keeps overlapping ticks within one budget', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const { repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  initFileStore(new MemoryFileStore());
  initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
  let enterClaim!: () => void;
  let finishClaim!: () => void;
  const claimEntered = new Promise<void>(resolve => { enterClaim = resolve; });
  const claimFinished = new Promise<void>(resolve => { finishClaim = resolve; });
  const claim = vi.spyOn(repo.expirationSweeps, 'claim').mockImplementation(async () => {
    enterClaim();
    await claimFinished;
    return null;
  });
  const collect = vi.spyOn(repo.spilledFiles, 'claimCollectible').mockResolvedValue([]);

  const first = runScheduledMaintenance('TEST', () => {});
  await claimEntered;
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  await runScheduledMaintenance('TEST', () => {});
  finishClaim();
  await first;

  expect(claim).toHaveBeenCalledTimes(1);
  expect(collect).toHaveBeenCalledTimes(1);
});

test('a failed maintenance heartbeat stops later phases and releases the tick', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const { repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  initFileStore(new MemoryFileStore());
  initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
  let enterClaim!: () => void;
  let finishClaim!: () => void;
  const claimEntered = new Promise<void>(resolve => { enterClaim = resolve; });
  const claimFinished = new Promise<void>(resolve => { finishClaim = resolve; });
  vi.spyOn(repo.expirationSweeps, 'claim')
    .mockImplementationOnce(async () => {
      enterClaim();
      await claimFinished;
      return null;
    })
    .mockResolvedValue(null);
  vi.spyOn(repo.scheduledMaintenance, 'renew')
    .mockRejectedValueOnce(new Error('lease renewal failed'))
    .mockResolvedValue();
  const collect = vi.spyOn(repo.spilledFiles, 'claimCollectible').mockResolvedValue([]);

  const first = runScheduledMaintenance('TEST', () => {});
  await claimEntered;
  await vi.advanceTimersByTimeAsync(60_000);
  finishClaim();
  await expect(first).rejects.toThrow('lease renewal failed');
  expect(collect).not.toHaveBeenCalled();

  await runScheduledMaintenance('TEST', () => {});
  expect(collect).toHaveBeenCalledOnce();
});

test('final heartbeat and release failures are both preserved', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const { repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  initFileStore(new MemoryFileStore());
  let enterImageSweep!: () => void;
  let finishImageSweep!: () => void;
  const imageSweepEntered = new Promise<void>(resolve => { enterImageSweep = resolve; });
  const imageSweepFinished = new Promise<void>(resolve => { finishImageSweep = resolve; });
  initImageCacheStore({
    async get() { return null; },
    async put() {},
    async sweepExpired() {
      enterImageSweep();
      await imageSweepFinished;
    },
  });
  vi.spyOn(repo.expirationSweeps, 'claim').mockResolvedValue(null);
  vi.spyOn(repo.spilledFiles, 'claimCollectible').mockResolvedValue([]);
  const renewalError = new Error('final heartbeat failed');
  vi.spyOn(repo.scheduledMaintenance, 'renew')
    .mockResolvedValueOnce()
    .mockResolvedValueOnce()
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(renewalError);
  const releaseError = new Error('release failed');
  vi.spyOn(repo.scheduledMaintenance, 'release').mockRejectedValueOnce(releaseError);

  const maintenance = runScheduledMaintenance('TEST', () => {});
  await imageSweepEntered;
  await vi.advanceTimersByTimeAsync(60_000);
  finishImageSweep();
  const error = await maintenance.catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors).toEqual([renewalError, releaseError]);
});

test('sweepUpstreamResponsesState drains expired rows while keeping live rows', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);

  await repo.upstreamResponsesState.upsert({
    upstreamId: 'up_a',
    apiKeyId: 'key_1',
    prefixHash: 'exp_1',
    responseId: 'r_e1',
    parentPrefixHash: null,
    expiresAt: 1_000,
  });
  await repo.upstreamResponsesState.upsert({
    upstreamId: 'up_a',
    apiKeyId: 'key_1',
    prefixHash: 'live',
    responseId: 'r_live',
    parentPrefixHash: null,
    expiresAt: 10_000,
  });

  expect(await sweepUpstreamResponsesState(2_000)).toBe(1);
  expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_a', 'key_1', ['exp_1'], 0)).toBeNull();
  expect(await repo.upstreamResponsesState.lookupLongestPrefix('up_a', 'key_1', ['live'], 2_000)).toEqual({
    prefixHash: 'live',
    responseId: 'r_live',
    expiresAt: 10_000,
  });
});

test('scheduled maintenance sweeps expired plugin KV entries and file blobs while keeping live and permanent entries', async () => {
  const now = Date.UTC(2026, 6, 23, 12);
  vi.useFakeTimers();
  vi.setSystemTime(now);

  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
  initDumpStore(new FileDumpStore(db, files));

  await repo.pluginStorage.kvSet('plugin.a', 'expired', '"gone"', now - 1, now - 1000);
  await repo.pluginStorage.kvSet('plugin.a', 'boundary', '"gone-now"', now, now - 1000);
  await repo.pluginStorage.kvSet('plugin.a', 'live', '"keep"', now + 1000, now - 1000);
  await repo.pluginStorage.kvSet('plugin.a', 'perm', '"keep-forever"', null, now - 1000);

  const expiredBlobKey = 'plugins-data/plugin.a/expired-hash';
  const liveBlobKey = 'plugins-data/plugin.a/live-hash';
  const permBlobKey = 'plugins-data/plugin.a/perm-hash';
  await files.put(expiredBlobKey, new Uint8Array([1]));
  await files.put(liveBlobKey, new Uint8Array([2]));
  await files.put(permBlobKey, new Uint8Array([3]));

  await repo.pluginStorage.filePut('plugin.a', {
    key: 'expired.bin',
    storageKey: expiredBlobKey,
    contentType: 'application/octet-stream',
    sizeBytes: 1,
    expiresAt: now,
    updatedAt: now - 1000,
  });
  await repo.pluginStorage.filePut('plugin.a', {
    key: 'live.bin',
    storageKey: liveBlobKey,
    contentType: 'application/octet-stream',
    sizeBytes: 1,
    expiresAt: now + 1000,
    updatedAt: now - 1000,
  });
  await repo.pluginStorage.filePut('plugin.a', {
    key: 'perm.bin',
    storageKey: permBlobKey,
    contentType: 'application/octet-stream',
    sizeBytes: 1,
    expiresAt: null,
    updatedAt: now - 1000,
  });

  await runScheduledMaintenance('TEST', () => {});

  expect(await repo.pluginStorage.kvGet('plugin.a', 'expired', 0)).toBeNull();
  expect(await repo.pluginStorage.kvGet('plugin.a', 'boundary', 0)).toBeNull();
  expect(await repo.pluginStorage.kvGet('plugin.a', 'live', now)).not.toBeNull();
  expect(await repo.pluginStorage.kvGet('plugin.a', 'perm', now)).not.toBeNull();

  expect(await repo.pluginStorage.fileGet('plugin.a', 'expired.bin', 0)).toBeNull();
  expect(await files.get(expiredBlobKey)).toBeNull();
  expect(await repo.pluginStorage.fileGet('plugin.a', 'live.bin', now)).not.toBeNull();
  expect(await files.get(liveBlobKey)).toEqual(new Uint8Array([2]));
  expect(await repo.pluginStorage.fileGet('plugin.a', 'perm.bin', now)).not.toBeNull();
  expect(await files.get(permBlobKey)).toEqual(new Uint8Array([3]));
});
