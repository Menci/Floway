import { describe, expect, test } from 'vitest';

import {
  readBoundedHttpResponseSnippet,
  readBufferedHttpResponseBody,
} from '../../src/http/read-response.ts';
import type { HttpTransportFailure } from '../../src/http/types.ts';
import { isRawNumber } from '@floway-dev/json-shared';
import { createHostScope, createStream, err, ok, type Result } from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();

describe('read-response helpers', () => {
  test('readBufferedHttpResponseBody parses JSON with raw numbers, text, empty bodies, and propagates transport errors', async () => {
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    try {
      const rawJson = '{"id":9007199254740993,"prob":1.0,"ok":true}';
      const jsonStream = createStream<Result<Uint8Array, HttpTransportFailure>>(host, () => (async function* () {
        yield ok(textEncoder.encode(rawJson.slice(0, 10)));
        yield ok(textEncoder.encode(rawJson.slice(10)));
      })());
      const jsonResult = await readBufferedHttpResponseBody(
        host,
        { status: 200, headers: [['content-type', 'application/json']] },
        jsonStream,
      );
      expect(jsonResult.ok).toBe(true);
      if (jsonResult.ok && jsonResult.value.kind === 'json') {
        const value = jsonResult.value.value as Record<string, unknown>;
        expect(isRawNumber(value.id)).toBe(true);
        expect(isRawNumber(value.prob)).toBe(true);
        expect(JSON.stringify(value)).toBe(rawJson);
      }

      const emptyResult = await readBufferedHttpResponseBody(
        host,
        { status: 204, headers: [] },
        null,
      );
      expect(emptyResult).toEqual(ok({ kind: 'none' }));

      const failure = new Error('mid-body reset');
      const errStream = createStream<Result<Uint8Array, HttpTransportFailure>>(host, () => (async function* () {
        yield ok(textEncoder.encode('partial'));
        yield err({ kind: 'transport', error: failure });
      })());
      const errResult = await readBufferedHttpResponseBody(
        host,
        { status: 500, headers: [['content-type', 'text/plain']] },
        errStream,
      );
      expect(errResult).toEqual(err({ kind: 'transport', error: failure }));
    } finally {
      host.close();
      await host.drainBackground();
    }
  });

  test('readBoundedHttpResponseSnippet truncates long bodies without exhausting the stream and reports empty/error bodies', async () => {
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    try {
      expect(await readBoundedHttpResponseSnippet(host, null)).toEqual(ok('<empty>'));

      let yieldedChunks = 0;
      const hugeStream = createStream<Result<Uint8Array, HttpTransportFailure>>(host, () => (async function* () {
        for (let i = 0; i < 50; i += 1) {
          yieldedChunks += 1;
          yield ok(textEncoder.encode('a'.repeat(1024)));
        }
      })());
      const snippet = await readBoundedHttpResponseSnippet(host, hugeStream, 1024);
      expect(snippet).toEqual(ok(`${'a'.repeat(1024)}...[truncated]`));
      expect(yieldedChunks).toBeLessThan(10);

      const exactStream = createStream<Result<Uint8Array, HttpTransportFailure>>(host, () => (async function* () {
        yield ok(textEncoder.encode('hello'));
      })());
      expect(await readBoundedHttpResponseSnippet(host, exactStream, 1024)).toEqual(ok('hello'));

      const transportErr = new Error('drop');
      const failedStream = createStream<Result<Uint8Array, HttpTransportFailure>>(host, () => (async function* () {
        yield err({ kind: 'transport', error: transportErr });
      })());
      expect(await readBoundedHttpResponseSnippet(host, failedStream)).toEqual(
        err({ kind: 'transport', error: transportErr }),
      );
    } finally {
      host.close();
      await host.drainBackground();
    }
  });
});
