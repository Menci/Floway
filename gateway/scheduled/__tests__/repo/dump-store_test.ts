import { expect, test, vi } from 'vitest';

import { collectSpilledFiles } from '../../src/spilled-files.ts';
import type { DumpBlobBody, DumpRecord, DumpWriteRecord } from '@floway-dev/gateway-contracts';
import { DumpAccumulator, FileDumpStore } from '@floway-dev/gateway-dump';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqlJsDatabase, createSqliteTestDb, mapRunChangeCount, migrationSqlByFilename, wrapSqlJsDatabase } from '@floway-dev/gateway-repo/testing';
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

const writeBody = (text: string): DumpBlobBody => ({
  kind: 'bytes',
  bytes: utf8(text),
});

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
    body: { kind: 'bytes', bytes: requestBody },
  },
  response: {
    status: 200,
    headers: [['content-type', 'application/json']],
    body: { type: 'bytes', body: utf8('{"id":"abc"}') },
  },
});

test('FileDumpStore spills large request and capture bodies into gzipped blobs, adopts them atomically, and retires on delete', async () => {
  const db = await openDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const putStreamSpy = vi.spyOn(files, 'putStream');
  const getStreamSpy = vi.spyOn(files, 'getStream');
  const store = new FileDumpStore(db, files, { spillThresholdBytes: 64 });

  const startedAt = Date.UTC(2026, 5, 1, 12, 0, 0);
  const recordId = '01HZZ0000000000000000000S1';
  const session = store.createSession('key_x', recordId, startedAt);

  const reqText = `{"payload":"${'request-chunk-'.repeat(12)}"}`;
  const reqBytes = utf8(reqText);
  const reqWriter = session.createRequestWriter('application/json');
  await reqWriter.write(reqBytes.subarray(0, 30));
  await reqWriter.write(reqBytes.subarray(30, 90));
  await reqWriter.write(reqBytes.subarray(90));
  const capturedReq = await reqWriter.finish();
  expect(capturedReq.kind).toBe('spilled');

  const upReqText = `{"upstream":"${'upstream-body-'.repeat(12)}"}`;
  const capturedUpReq = await session.captureBlobBytes(utf8(upReqText), 'application/json');
  expect(capturedUpReq.kind).toBe('spilled');

  // Simulate an aborted mid-upload exchange whose staged blob is never referenced in the final record.
  const abortedWriter = session.createBlobWriter('application/json');
  await abortedWriter.write(utf8('x'.repeat(100)));
  await abortedWriter.abort(new Error('reset'));

  // 3 putStream calls so far: request, upstream blob, and aborted blob.
  expect(putStreamSpy).toHaveBeenCalledTimes(3);

  const base = baseRecord(recordId, startedAt + 100);
  const record: DumpWriteRecord = {
    ...base,
    meta: { ...base.meta, requestBytes: reqBytes.byteLength },
    request: { ...base.request, body: capturedReq },
    capture: {
      exchanges: [{
        upstreamId: 'up_1',
        request: { url: 'https://up.test/v1/responses', method: 'POST', headers: [['content-type', 'application/json']], body: capturedUpReq },
        response: { status: 200, headers: [['content-type', 'text/plain']], body: writeBody('ok'), complete: true, error: null },
        error: null,
      }],
    },
  };
  await store.put('key_x', record);
  // Only response body + small capture JSON uploaded on put() (neither pre-spilled body re-uploaded).
  expect(putStreamSpy).toHaveBeenCalledTimes(5);

  // Discarding the session after put() cleans up ONLY the unreferenced aborted blob and keeps owned files intact.
  await session.discard();
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'staged'").first<{ count: number }>())?.count).toBe(0);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'owned'").first<{ count: number }>())?.count).toBe(4);
  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_record_blobs WHERE record_id = ?').bind(recordId).first<{ count: number }>())?.count).toBe(1);

  getStreamSpy.mockClear();
  const fetched = await readWire(store, recordId);
  assertExists(fetched);
  // Single read each: capture JSON, spilled capture blob, request body, response body (no double UTF-8 scan).
  expect(getStreamSpy).toHaveBeenCalledTimes(4);
  assertEquals(fetched.request.body, { encoding: 'utf8', data: reqText });
  assertEquals(fetched.capture?.exchanges[0]?.request.body, { encoding: 'utf8', data: upReqText });

  // Deleting the dump record cascades through dump_record_blobs and retires all 4 owned files.
  await db.prepare('DELETE FROM dump_records WHERE id = ?').bind(recordId).run();
  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_record_blobs').first<{ count: number }>())?.count).toBe(0);
  expect((await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state = 'retired'").first<{ count: number }>())?.count).toBe(4);
  await collectSpilledFiles(Date.now() + 1);
  expect((await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>())?.count).toBe(0);
});

test('migration 0123 retires legacy binary-framed capture records while preserving non-capture records', async () => {
  const raw = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0123_dump_record_blobs.sql') break;
      raw.run(sql);
    }
    const db = wrapSqlJsDatabase(raw);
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
      dumpRetentionSeconds: 3600,
    });
    const capKey = 'dumps/v1/key_x/2026060112/old-cap-1.resp.up.gz';
    await db.prepare(
      "INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after) VALUES (?, 'dump-response-upstream', json_array('key_x', 'old-cap'), 'staged', 9999999999999)",
    ).bind(capKey).run();
    await db.prepare(
      `INSERT INTO dump_records (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor, response_upstream_body_descriptor)
       VALUES ('key_x', 'old-cap', 1000, NULL, '{}', '[]', NULL, NULL, NULL, ?)`,
    ).bind(JSON.stringify({ key: capKey, type: 'capture' })).run();
    await db.prepare(
      `INSERT INTO dump_records (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor, response_upstream_body_descriptor)
       VALUES ('key_x', 'keep-plain', 1001, NULL, '{}', '[]', NULL, NULL, NULL, NULL)`,
    ).run();

    const migration0123 = migrationSqlByFilename.find(([name]) => name === '0123_dump_record_blobs.sql');
    assertExists(migration0123);
    raw.run(migration0123[1]);

    expect(await db.prepare('SELECT id FROM dump_records ORDER BY id').all<{ id: string }>()).toMatchObject({
      results: [{ id: 'keep-plain' }],
    });
    expect(await db.prepare('SELECT state FROM spilled_files WHERE file_key = ?').bind(capKey).first<{ state: string }>()).toEqual({
      state: 'retired',
    });
  } finally {
    raw.close();
  }
});

test('DumpAccumulator shares spilled upstream response blob with translated upstream view without duplicating files', async () => {
  const db = await openDb();
  const repo = new SqlRepo(db);
  initRepo(repo);
  const files = new MemoryFileStore();
  initFileStore(files);
  const store = new FileDumpStore(db, files, { spillThresholdBytes: 64 });

  const dump = new DumpAccumulator(
    { id: 'key_x' },
    { method: 'POST', path: '/v1/messages', headers: [['content-type', 'application/json']], bodyByteLength: 2, streamError: null },
    utf8('{}'),
    Date.UTC(2026, 5, 1, 12, 0, 0),
    { repo, dumpStore: store, dumpBroker: { async publish() {}, async closeChannel() {}, subscribe: () => (async function*() {})() } },
  );
  dump.setUpstreamTargetApi('openaiResponses');
  const payload = `{"output":"${'translated-'.repeat(20)}"}`;
  const recorder = dump.httpCapture({
    upstreamId: 'up_1',
    url: 'https://up.test/v1/responses',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: utf8('{}'),
  });
  recorder.recordResponse({ status: 200, headers: [['content-type', 'application/json']] });
  recorder.recordChunk(utf8(payload));
  recorder.finish();
  dump.setUpstream('up_1');

  await dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'application/json']],
    rawCaptured: true,
    streamed: false,
    bytes: utf8('{"ok":true}'),
    payloadBytes: 11,
    streamError: null,
  });

  expect((await db.prepare('SELECT COUNT(*) AS count FROM dump_record_blobs WHERE record_id = ?').bind(dump.recordId).first<{ count: number }>())?.count).toBe(1);
  const wire = await readWire(store, dump.recordId);
  expect(wire?.capture?.exchanges[0]?.response?.body).toEqual({ encoding: 'utf8', data: payload });
  expect(wire?.response.upstream?.body).toEqual({ type: 'bytes', body: { encoding: 'utf8', data: payload } });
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
  // Request, response (stream events), and capture JSON all stream via putStream.
  expect(putStreamSpy).toHaveBeenCalledTimes(3);

  const loaded = await readWire(store, record.meta.id);
  // Request body carries stored encoding so every stored file is read once.
  expect(getStreamSpy).toHaveBeenCalledTimes(3);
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
    upstream: { status: 400, headers: [], body: { type: 'bytes', body: { kind: 'bytes', bytes: utf8('{"e":1}') } } },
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
        body: { kind: 'bytes', bytes },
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
