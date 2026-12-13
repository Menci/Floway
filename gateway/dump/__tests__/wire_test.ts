import { test } from 'vitest';

import { dumpRecordToWire, encodeBodyForWire, encodeBodyStreamForWire } from '../src/wire.ts';
import type { StoredDumpRecord } from '@floway-dev/gateway-contracts';
import { assertEquals } from '@floway-dev/test-utils';

const baseStored = (overrides: Partial<StoredDumpRecord> = {}): StoredDumpRecord => ({
  meta: {
    id: 'rec',
    startedAt: 0,
    completedAt: 1,
    method: 'POST',
    path: '/v1/x',
    status: 200,
    upstream: null,
    model: null,
    inputTokens: null,
    outputTokens: null,
    requestBytes: 0,
    responseBytes: 0,
    durationMs: 1,
    error: null,
  },
  request: { method: 'POST', path: '/v1/x', headers: [], body: new Uint8Array() },
  response: { status: 200, headers: [], body: { type: 'none' } },
  ...overrides,
});

test('dumpRecordToWire recognizes structured textual suffixes without accepting near matches', () => {
  const structured = dumpRecordToWire(baseStored({
    request: {
      method: 'POST',
      path: '/v1/x',
      headers: [['content-type', 'Application/Problem+JSON; charset=utf-8']],
      body: new TextEncoder().encode('{"error":"bad"}'),
    },
  }));
  assertEquals(structured.request.body.encoding, 'utf8');

  const nearMatch = dumpRecordToWire(baseStored({
    request: {
      method: 'POST',
      path: '/v1/x',
      headers: [['content-type', 'application/jsonish']],
      body: new TextEncoder().encode('{"not":"json"}'),
    },
  }));
  assertEquals(nearMatch.request.body.encoding, 'base64');
});

// A content-type that claims to be text but carries bytes that do not decode
// as UTF-8 falls through to base64 so the wire never silently corrupts.
test('dumpRecordToWire falls back to base64 when textual content-type carries non-UTF-8 bytes', () => {
  const bytes = new Uint8Array([0xFF, 0xFE, 0xFD]);
  const wire = dumpRecordToWire(baseStored({
    request: {
      method: 'POST',
      path: '/v1/x',
      headers: [['content-type', 'text/plain']],
      body: bytes,
    },
  }));
  assertEquals(wire.request.body.encoding, 'base64');
  const binary = atob(wire.request.body.data);
  assertEquals(Array.from(binary, c => c.charCodeAt(0)), [0xFF, 0xFE, 0xFD]);
});

test('dumpRecordToWire redacts upstream credentials from exchange and legacy headers', () => {
  const wire = dumpRecordToWire(baseStored({
    capture: {
      exchanges: [{
        upstreamId: 'u',
        request: {
          url: 'https://upstream.test',
          method: 'POST',
          headers: [['authorization', 'Bearer secret'], ['content-type', 'application/json']],
          body: { encoding: 'utf8', data: '{}' },
        },
        response: { status: 200, headers: [['x-api-key', 'secret'], ['x-request-id', 'trace']], body: { encoding: 'utf8', data: '{}' }, complete: true, error: null },
        error: null,
      }],
      response: { body: { encoding: 'utf8', data: '{}' }, complete: true, error: null },
    },
    response: {
      status: 200,
      headers: [],
      body: { type: 'none' },
      upstream: { status: 200, headers: [['set-cookie', 'secret']], body: { type: 'none' } },
    },
  }));

  assertEquals(wire.capture?.exchanges[0]?.request.headers, [['authorization', '[redacted]'], ['content-type', 'application/json']]);
  assertEquals(wire.capture?.exchanges[0]?.response?.headers, [['x-api-key', '[redacted]'], ['x-request-id', 'trace']]);
  assertEquals(wire.response.upstream?.headers, [['set-cookie', '[redacted]']]);
});

test('encodeBodyStreamForWire matches encodeBodyForWire across split multi-byte UTF-8 and irregular binary chunks', async () => {
  const streamFrom = (chunks: readonly Uint8Array[]) => (): ReadableStream<Uint8Array> => {
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= chunks.length) { controller.close(); return; }
        controller.enqueue(chunks[i]!);
        i += 1;
      },
    });
  };

  // Multi-byte UTF-8 emoji split across chunk boundary.
  const utf8Bytes = new TextEncoder().encode('hello 🌍 world');
  const splitUtf8 = await encodeBodyStreamForWire(
    streamFrom([utf8Bytes.subarray(0, 8), utf8Bytes.subarray(8)]),
    'application/json',
  );
  assertEquals(splitUtf8, encodeBodyForWire(utf8Bytes, 'application/json'));

  // Irregular 1/1/2/5-byte binary chunks exercise carry bridging and aligned slices.
  const binary = new Uint8Array([0xff, 0xfe, 0xfd, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
  const streamedBinary = await encodeBodyStreamForWire(
    streamFrom([
      binary.subarray(0, 1),
      binary.subarray(1, 2),
      binary.subarray(2, 4),
      binary.subarray(4, 9),
      binary.subarray(9),
    ]),
    'text/plain',
  );
  assertEquals(streamedBinary, encodeBodyForWire(binary, 'text/plain'));
});
