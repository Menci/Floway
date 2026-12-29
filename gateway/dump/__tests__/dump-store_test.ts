import { expect, test } from 'vitest';

import { FileDumpStore } from '../src/dump-store.ts';
import { encodeDumpBodyDescriptor, encodeDumpHeaders, encodePersistedDumpMetadata } from '../src/storage-codec.ts';
import { fakeMeta } from './test-fixtures.ts';
import { gzipBytes, type FileStore, type SqlDatabase } from '@floway-dev/platform';

const stubSingleRowDb = (row: Record<string, unknown> | null): SqlDatabase => {
  const statement = {
    bind: () => statement,
    first: async <T>() => row as T | null,
    all: async <T>() => ({ results: (row ? [row] : []) as T[], success: true, meta: { changes: 0 } }),
    run: async () => ({ results: [], success: true, meta: { changes: 0 } }),
  };
  return {
    prepare: () => statement,
    batch: async () => [],
    exec: async () => {},
  };
};

const trackedFileStore = (entries: ReadonlyMap<string, Uint8Array>) => {
  let openHandles = 0;
  let openCalls = 0;
  const files: FileStore = {
    async put() {},
    async putStream() {},
    async get(key) { return entries.get(key) ?? null; },
    async getStream(key) {
      const bytes = entries.get(key);
      if (bytes === undefined) return null;
      openCalls += 1;
      openHandles += 1;
      let closed = false;
      let offset = 0;
      const close = () => {
        if (closed) return;
        closed = true;
        openHandles -= 1;
      };
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.byteLength) {
            close();
            controller.close();
            return;
          }
          const end = Math.min(offset + 64, bytes.byteLength);
          controller.enqueue(bytes.subarray(offset, end));
          offset = end;
        },
        cancel() {
          close();
        },
      }, { highWaterMark: 0 });
    },
    async deleteKeys() {},
  };
  return {
    files,
    get openHandles() { return openHandles; },
    get openCalls() { return openCalls; },
  };
};

const flushMicrotasks = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 20));
};

test('openWireStream closes capture JSON before returning and releases spilled blob handles on mid-stream cancel', async () => {
  const bodyBytes = new Uint8Array(256 * 1024);
  let state = 0x1234_5678;
  for (let i = 0; i < bodyBytes.byteLength; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    bodyBytes[i] = state >>> 24;
  }
  const blobKey = 'dumps/v1/k1/2026122800/r1.blob.0.gz';
  const captureKey = 'dumps/v1/k1/2026122800/r1.resp.up.gz';
  const gzBlob = await gzipBytes(bodyBytes);
  const gzCapture = await gzipBytes(new TextEncoder().encode(JSON.stringify({
    capture: {
      exchanges: [{
        upstreamId: 'u1',
        request: {
          url: 'https://u1.test',
          method: 'POST',
          headers: [['content-type', 'application/octet-stream']],
          body: { fileKey: blobKey, encoding: 'base64' },
        },
        response: null,
        error: null,
      }],
    },
  })));

  const tracked = trackedFileStore(new Map([[captureKey, gzCapture], [blobKey, gzBlob]]));
  const store = new FileDumpStore(stubSingleRowDb({
    id: 'r1',
    upstream_id: null,
    upstream_name: null,
    upstream_kind: null,
    upstream_hue: null,
    meta_json: encodePersistedDumpMetadata(fakeMeta({ id: 'r1' }), 'meta'),
    request_headers_json: encodeDumpHeaders([], 'req headers'),
    response_headers_json: null,
    request_body_descriptor: null,
    response_body_descriptor: null,
    response_upstream_body_descriptor: encodeDumpBodyDescriptor({ key: captureKey, type: 'capture' }, 'up desc'),
  }), tracked.files);

  const wire = await store.openWireStream('k1', 'r1');
  expect(wire).not.toBeNull();
  // Capture JSON was validated and closed; spilled blob has not opened yet.
  expect(tracked.openCalls).toBe(1);
  expect(tracked.openHandles).toBe(0);

  const reader = wire!.getReader();
  for (let i = 0; i < 6; i += 1) {
    const step = await reader.read();
    if (step.done) break;
  }
  expect(tracked.openCalls).toBe(2);
  await reader.cancel('discarded mid-blob');
  await flushMicrotasks();
  expect(tracked.openHandles).toBe(0);
});

test('corrupt request headers fail openWireStream before opening a capture file handle', async () => {
  const captureKey = 'dumps/v1/k1/2026122800/r2.resp.up.gz';
  const tracked = trackedFileStore(new Map([[captureKey, new Uint8Array([1, 2, 3])]]));
  const store = new FileDumpStore(stubSingleRowDb({
    id: 'r2',
    upstream_id: null,
    upstream_name: null,
    upstream_kind: null,
    upstream_hue: null,
    meta_json: encodePersistedDumpMetadata(fakeMeta({ id: 'r2' }), 'meta'),
    request_headers_json: '{bad json',
    response_headers_json: null,
    request_body_descriptor: null,
    response_body_descriptor: null,
    response_upstream_body_descriptor: encodeDumpBodyDescriptor({ key: captureKey, type: 'capture' }, 'up desc'),
  }), tracked.files);

  await expect(store.openWireStream('k1', 'r2')).rejects.toThrow();
  expect(tracked.openCalls).toBe(0);
  expect(tracked.openHandles).toBe(0);
});
