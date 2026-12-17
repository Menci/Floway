import { expect, test, vi } from 'vitest';

import { collectSpilledFiles } from '../../src/spilled-files.ts';
import type { DumpRecord, DumpWriteBody, DumpWriteRecord } from '@floway-dev/gateway-contracts';
import { FileDumpStore } from '@floway-dev/gateway-dump';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb, mapRunChangeCount } from '@floway-dev/gateway-repo/testing';
import { initFileStore } from '@floway-dev/platform';
import type { SqlDatabase } from '@floway-dev/platform';
import { assertEquals, assertExists, MemoryFileStore } from '@floway-dev/test-utils';

const openDb = async (): Promise<SqlDatabase> => {
  const db = await createSqliteTestDb();
  await new SqlRepo(db).apiKeys.save({
    id: 'key_x',
    userId: 1,
    name: 'Dump key',
    key: 'raw-dump-key',
    serverSecret: '44'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    enabled: true,
    deletedAt: null,
    dumpRetentionSeconds: 10 * 365 * 24 * 60 * 60,
  });
  return db;
};

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

const writeBody = (text: string): DumpWriteBody => {
  const bytes = utf8(text);
  return {
    byteLength: bytes.byteLength,
    open: () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
  };
};

const readWire = async (store: FileDumpStore, id: string): Promise<DumpRecord | null> => {
  const stream = await store.openWireStream('key_x', id);
  return stream === null ? null : await new Response(stream).json() as DumpRecord;
};

const requestBody = utf8('{"hello":"world"}');

const baseRecord = (id: string, completedAt: number): DumpWriteRecord => ({
  meta: {
    id, startedAt: completedAt - 1, completedAt, method: 'POST', path: '/v1/x', status: 200,
    upstream: null, model: 'm', inputTokens: 1, outputTokens: 2,
    requestBytes: 3, responseBytes: 4, durationMs: 1, error: null,
  },
  request: {
    method: 'POST', path: '/v1/x',
    headers: [['content-type', 'application/json']],
    body: { encoding: 'identity', bytes: requestBody, decodedByteLength: requestBody.byteLength },
  },
  response: {
    status: 200,
    headers: [['content-type', 'application/json']],
    body: { type: 'bytes', body: utf8('{"id":"abc"}') },
  },
});

test('FileDumpStore prepares request gzip before terminal persistence', async () => {
  const db = await openDb();
  const files = new MemoryFileStore();
  const store = new FileDumpStore(db, files);
  const raw = utf8(`{"content":"${'repeatable '.repeat(4096)}"}`);
  const prepared = await store.prepareRequestBody(raw);
  const base = baseRecord('01HZZ0000000000000000000P1', Date.UTC(2026, 5, 1, 12, 0, 0));
  const record: DumpWriteRecord = {
    ...base,
    meta: { ...base.meta, requestBytes: raw.byteLength },
    request: {
      method: 'POST',
      path: '/v1/x',
      headers: [['content-type', 'application/json']],
      body: prepared,
    },
  };

  assertEquals(prepared.encoding, 'gzip');
  assertEquals(prepared.decodedByteLength, raw.byteLength);
  assertEquals(prepared.bytes.byteLength < raw.byteLength, true);
  await store.put('key_x', record);
  const fetched = await readWire(store, record.meta.id);
  assertExists(fetched);
  assertEquals(fetched.request.body, { encoding: 'utf8', data: new TextDecoder().decode(raw) });
});

test('FileDumpStore applies retention immediately and retires exact expired files', async () => {
  const db = await openDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const store = new FileDumpStore(db, files);
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  // Old bucket 9:xx, current bucket 12:xx.
  await store.put('key_x', baseRecord('01HZZ0000000000000000000A1', Date.UTC(2026, 5, 1, 9, 0, 0)));
  await store.put('key_x', baseRecord('01HZZ0000000000000000000A2', now));
  await repo.apiKeys.update('key_x', { dumpRetentionSeconds: 2 * 3600 });
  const originalNow = Date.now;
  Date.now = () => now + 1;
  try {
    const left = await store.list('key_x', { limit: 10 });
    assertEquals(left.map(m => m.id), ['01HZZ0000000000000000000A2']);
    const afterExpiredCursor = await store.list('key_x', { limit: 10, before: '01HZZ0000000000000000000A1' });
    assertEquals(afterExpiredCursor, []);
    const prepare = vi.spyOn(db, 'prepare');
    assertEquals(await store.deleteExpiredBatch('key_x', now + 1, 100), 1);
    const fallbackSql = prepare.mock.calls.at(-1)?.[0];
    prepare.mockRestore();
    assertExists(fallbackSql);
    const { results: fallbackPlan } = await db
      .prepare(`EXPLAIN QUERY PLAN ${fallbackSql}`)
      .bind('key_x', 'key_x', 99)
      .all<{ detail: string }>();
    expect(fallbackPlan.map(row => row.detail)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^SCALAR SUBQUERY\b/),
      expect.stringContaining('SEARCH records USING COVERING INDEX idx_dump_records_key_created'),
    ]));
    const afterDeletedCursor = await store.list('key_x', { limit: 10, before: '01HZZ0000000000000000000A1' });
    assertEquals(afterDeletedCursor, []);
    await collectSpilledFiles(now + 1);
  } finally {
    Date.now = originalNow;
  }

  const { results: remainingFiles } = await db
    .prepare("SELECT file_key FROM spilled_files WHERE state = 'owned' ORDER BY file_key")
    .all<{ file_key: string }>();
  assertEquals(remainingFiles.every(row => !row.file_key.includes('2026060109')), true);
});

test('FileDumpStore counts returned dump rows instead of trigger-amplified changes', async () => {
  const db = await openDb();
  const repo = new SqlRepo(db);
  const files = new MemoryFileStore();
  const store = new FileDumpStore(db, files);
  await store.put('key_x', baseRecord('01HZZ0000000000000000000C1', Date.UTC(2026, 5, 1, 9)));
  await store.put('key_x', baseRecord('01HZZ0000000000000000000C2', Date.UTC(2026, 5, 1, 10)));
  await repo.apiKeys.update('key_x', { dumpRetentionSeconds: null });

  const d1LikeStore = new FileDumpStore(mapRunChangeCount(db, changes => changes * 3), files);
  expect(await d1LikeStore.deleteExpiredBatch('key_x', Date.now(), 1)).toBe(1);
  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_records').first<{ count: number }>())?.count).toBe(1);
});

test('a record-ID race leaves only the losing write\'s uniquely keyed files collectible', async () => {
  const db = await openDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const store = new FileDumpStore(db, files);
  const record = baseRecord('01HZZ0000000000000000000A3', Date.now());
  await store.put('key_x', record);

  await expect(store.put('key_x', record)).rejects.toThrow();
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'owned'").first<{ count: number }>())?.count).toBe(2);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'staged'").first<{ count: number }>())?.count).toBe(2);

  await collectSpilledFiles(Date.now() + 60 * 60 * 1000 + 1);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'staged'").first<{ count: number }>())?.count).toBe(0);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'owned'").first<{ count: number }>())?.count).toBe(2);
  assertExists(await readWire(store, record.meta.id));
});

test('FileDumpStore round-trips raw exchanges and parsed events in one owned spill', async () => {
  const db = await openDb();
  const files = new MemoryFileStore();
  const store = new FileDumpStore(db, files);
  const record = baseRecord('raw-exchange', Date.now());
  record.capture = {
    exchanges: [{ upstreamId: 'u', request: { url: 'https://u.test', method: 'POST', headers: [], body: writeBody('{"model":"upstream"}') }, response: { status: 200, headers: [['content-type', 'text/event-stream']], body: writeBody('data: {broken\n'), complete: false, error: 'socket reset' }, error: null }],
    response: { body: writeBody('downstream'), complete: true, error: null },
  };
  record.response = { ...record.response, upstream: { status: 200, headers: [['x-trace', 'upstream']], body: { type: 'stream', events: [{ ts: 0, frame: { type: 'done' } }] } } };
  await store.put('key_x', record);
  const wire = await readWire(store, record.meta.id);
  expect(wire?.capture).toEqual({
    exchanges: [{ upstreamId: 'u', request: { url: 'https://u.test', method: 'POST', headers: [], body: { encoding: 'base64', data: 'eyJtb2RlbCI6InVwc3RyZWFtIn0=' } }, response: { status: 200, headers: [['content-type', 'text/event-stream']], body: { encoding: 'utf8', data: 'data: {broken\n' }, complete: false, error: 'socket reset' }, error: null }],
    response: { body: { encoding: 'utf8', data: 'downstream' }, complete: true, error: null },
  });
  expect(wire?.response.upstream).toEqual({ status: 200, headers: [['x-trace', 'upstream']], body: { type: 'stream', events: [{ ts: 0, frame: { type: 'done' } }] } });
  const spill = await db.prepare("SELECT file_key, state FROM spilled_files WHERE owner_kind = 'dump-response-upstream'").first<{ file_key: string; state: string }>();
  expect(spill?.state).toBe('owned');
  await db.prepare('DELETE FROM dump_records WHERE id = ?').bind(record.meta.id).run();
  expect((await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(spill!.file_key).first<{ state: string }>())?.state).toBe('retired');
});

test('FileDumpStore filters all retained history before applying the page limit', async () => {
  const db = await openDb();
  const store = new FileDumpStore(db, new MemoryFileStore());
  const now = Date.now();
  for (let i = 0; i < 5; i++) {
    const record = baseRecord(`filter-${i}`, now - i);
    record.meta.model = i === 4 ? 'needle-model' : 'other';
    record.meta.error = i === 4 ? { kind: 'failed', reason: 'socket reset' } : null;
    await store.put('key_x', record);
  }
  expect((await store.list('key_x', { q: 'needle', limit: 1 })).map(meta => meta.id)).toEqual(['filter-4']);
  expect((await store.list('key_x', { q: 'SOCKET', failures: true, limit: 1 })).map(meta => meta.id)).toEqual(['filter-4']);
  expect(await store.list('key_x', { q: "' OR 1=1 --", limit: 1 })).toEqual([]);
  expect(await store.list('other-key', { q: 'needle', limit: 1 })).toEqual([]);
});

test('FileDumpStore streams gzip writes through putStream and gunzip reads through getStream', async () => {
  const db = await openDb();
  const files = new MemoryFileStore();
  const putStreamSpy = vi.spyOn(files, 'putStream');
  const getStreamSpy = vi.spyOn(files, 'getStream');
  const store = new FileDumpStore(db, files);

  const record = baseRecord('streamed-dump', Date.now());
  record.response = {
    status: 200,
    headers: [['content-type', 'text/event-stream']],
    body: { type: 'stream', events: [{ ts: 5, frame: { type: 'event', event: { text: 'hi' } } }, { ts: 10, frame: { type: 'done' } }] },
  };
  record.capture = {
    exchanges: [{
      upstreamId: 'up_1',
      request: { url: 'https://up.test/v1/chat', method: 'POST', headers: [], body: writeBody('{"prompt":"hello"}') },
      response: { status: 200, headers: [], body: writeBody('data: hi\n\n'), complete: true, error: null },
      error: null,
    }],
  };

  await store.put('key_x', record);
  // Request (identity), response (stream events), and capture frame all stream via putStream.
  expect(putStreamSpy).toHaveBeenCalledTimes(3);

  const loaded = await readWire(store, record.meta.id);
  // A textual request body is read twice (encoding check, then copy); the events file and the capture frame once.
  expect(getStreamSpy).toHaveBeenCalledTimes(4);
  expect(loaded?.request.body).toEqual({ encoding: 'utf8', data: '{"hello":"world"}' });
  expect(loaded?.response.body).toEqual({ type: 'stream', events: [{ ts: 5, frame: { type: 'event', event: { text: 'hi' } } }, { ts: 10, frame: { type: 'done' } }] });
  expect(loaded?.capture?.exchanges[0]?.request.body).toEqual({ encoding: 'base64', data: 'eyJwcm9tcHQiOiJoZWxsbyJ9' });
  expect(loaded?.capture?.exchanges[0]?.response?.body).toEqual({ encoding: 'base64', data: 'ZGF0YTogaGkKCg==' });

  // Missing file key from getStream surfaces an explicit error.
  const firstKey = putStreamSpy.mock.calls[0]![0];
  await files.deleteKeys([firstKey]);
  await expect(readWire(store, record.meta.id)).rejects.toThrow(firstKey);
});

test('FileDumpStore streams the wire record for every response shape', async () => {
  const db = await openDb();
  const store = new FileDumpStore(db, new MemoryFileStore());
  const now = Date.now();

  const none = baseRecord('wire-none', now);
  none.response = { status: 502, headers: [], body: { type: 'none' } };
  const empty = baseRecord('wire-empty', now);
  empty.response = { status: 204, headers: [['content-type', 'application/json']], body: { type: 'bytes', body: new Uint8Array() } };
  const binary = baseRecord('wire-binary', now);
  binary.response = {
    status: 200,
    headers: [['content-type', 'application/octet-stream']],
    body: { type: 'bytes', body: new Uint8Array([0xff, 0x00]) },
    upstream: { status: 400, headers: [], body: { type: 'bytes', body: utf8('{"e":1}') } },
  };
  for (const record of [none, empty, binary]) await store.put('key_x', record);

  expect((await readWire(store, 'wire-none'))?.response).toEqual({ status: 200, headers: [], body: { type: 'none' } });
  expect((await readWire(store, 'wire-empty'))?.response.body).toEqual({ type: 'bytes', body: { encoding: 'utf8', data: '' } });
  const wire = await readWire(store, 'wire-binary');
  expect(wire?.response.body).toEqual({ type: 'bytes', body: { encoding: 'base64', data: '/wA=' } });
  // The upstream view of a record without a capture keeps neither status nor headers.
  expect(wire?.response.upstream).toEqual({ status: null, headers: [], body: { type: 'bytes', body: { encoding: 'base64', data: 'eyJlIjoxfQ==' } } });
  expect(wire?.meta).toEqual({ ...binary.meta, upstream: null });
  expect(wire?.request).toEqual({ method: 'POST', path: '/v1/x', headers: [['content-type', 'application/json']], body: { encoding: 'utf8', data: '{"hello":"world"}' } });

  expect(await store.openWireStream('key_x', 'missing')).toBeNull();
  expect(await store.openWireStream('other-key', 'wire-none')).toBeNull();
});

test('FileDumpStore streams a multi-megabyte captured body in bounded chunks', async () => {
  const db = await openDb();
  const store = new FileDumpStore(db, new MemoryFileStore());
  const bytes = Uint8Array.from({ length: 6 * 1024 * 1024 }, (_, i) => (i * 131 + 17) & 0xff);
  const record = baseRecord('wire-large', Date.now());
  record.capture = {
    exchanges: [{
      upstreamId: 'u',
      request: {
        url: 'https://u.test',
        method: 'POST',
        headers: [['content-type', 'application/octet-stream']],
        body: { byteLength: bytes.byteLength, open: () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) },
      },
      response: null,
      error: null,
    }],
  };
  await store.put('key_x', record);

  const stream = await store.openWireStream('key_x', record.meta.id);
  const parts: Uint8Array[] = [];
  for await (const chunk of stream!) parts.push(chunk);
  expect(Math.max(...parts.map(part => part.byteLength))).toBeLessThanOrEqual(80 * 1024);
  const wire = JSON.parse(Buffer.concat(parts).toString('utf8')) as DumpRecord;
  expect(wire.capture?.exchanges[0]?.request.body).toEqual({ encoding: 'base64', data: Buffer.from(bytes).toString('base64') });
});
