import { expect, test } from 'vitest';

import { createDumpSpillSession } from '../src/body-writer.ts';
import { createHttpCapture } from '../src/http-capture.ts';
import { readStreamBytes } from '../src/stream.ts';
import type { DumpBlobBody, DumpWriteExchange } from '@floway-dev/gateway-contracts';
import { encodeJsonBody } from '@floway-dev/json-shared';
import { compose, optional, required, secret } from '@floway-dev/pipeline';
import { createGunzipTransform, createGzipTransform } from '@floway-dev/platform';
import { runPipeline } from '@floway-dev/test-utils';
import {
  sendHttpStage,
  upstreamSpace,
  type HttpTransportFailure,
  type UpstreamHttpService,
  type UpstreamServices,
} from '@floway-dev/upstream';
import { stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const makeTestUpstreamServices = (http: UpstreamHttpService): UpstreamServices =>
  stubUpstreamServices({ http });

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const bodyBytes = (body: DumpBlobBody | undefined): Uint8Array => {
  if (body?.kind !== 'bytes') throw new Error(`expected in-memory bytes body, got ${body?.kind}`);
  return body.bytes;
};
const bodyText = (body: DumpBlobBody | undefined): string => new TextDecoder().decode(bodyBytes(body));

const sendHttpPipeline = compose({
  name: 'test:http-capture:send-http',
  spaces: [upstreamSpace],
  request: {
    upstream: required,
    'outbound.http.url': required,
    'outbound.http.method': required,
    'outbound.http.headers': required,
    'outbound.http.body': required,
  },
  response: {
    'outbound.http.response': required,
    'outbound.dialStartedAt': optional,
  },
  stages: [sendHttpStage],
});

test('redacts sealed Secret headers at rest while preserving repeated header line order', async () => {
  const exchanges: DumpWriteExchange[] = [];
  const { capture, finalize } = createHttpCapture(exchanges);

  const recorder = capture({
    upstreamId: 'upstream-1',
    url: 'https://upstream.test/v1/messages',
    method: 'POST',
    headers: [
      ['Authorization', secret('Bearer super-secret-token')],
      ['X-Repeated', 'first'],
      ['X-Repeated', 'second'],
      ['content-type', 'application/json'],
    ],
    body: encodeJsonBody({ model: 'claude' }),
  });

  recorder.recordResponse({
    status: 200,
    headers: [
      ['content-type', 'text/event-stream'],
      ['x-request-id', 'trace-1'],
      ['x-token', secret('secret-response-token')],
    ],
  });
  recorder.recordChunk(utf8('data: hello\n\n'));
  recorder.finish();
  await finalize();

  expect(exchanges).toHaveLength(1);
  expect(exchanges[0]?.request.headers).toEqual([
    ['Authorization', '[redacted]'],
    ['X-Repeated', 'first'],
    ['X-Repeated', 'second'],
    ['content-type', 'application/json'],
  ]);
  expect(exchanges[0]?.response?.headers).toEqual([
    ['content-type', 'text/event-stream'],
    ['x-request-id', 'trace-1'],
    ['x-token', '[redacted]'],
  ]);
  expect(exchanges[0]?.response?.complete).toBe(true);
  expect(bodyText(exchanges[0]?.response?.body)).toBe('data: hello\n\n');
  expect(bodyBytes(exchanges[0]?.response?.body).byteLength).toBe(13);
});

test('defensively copies request and response body buffers so caller mutations cannot corrupt stored dump data', async () => {
  const exchanges: DumpWriteExchange[] = [];
  const { capture, finalize } = createHttpCapture(exchanges);

  const reqBuf = utf8('{"hello":"world"}');
  const recorder = capture({
    upstreamId: 'u',
    url: 'https://upstream.test/chat',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: reqBuf,
  });
  reqBuf.fill(0x78);

  recorder.recordResponse({
    status: 200,
    headers: [['content-type', 'text/plain']],
  });
  const chunk = utf8('immutable-chunk');
  recorder.recordChunk(chunk);
  chunk.fill(0x21);
  recorder.finish();
  await finalize();

  expect(bodyText(exchanges[0]?.request.body)).toBe('{"hello":"world"}');
  expect(bodyText(exchanges[0]?.response?.body)).toBe('immutable-chunk');
});

test('integrates with sendHttpStage across success, streaming errors, dial failures, and binary bytes', async () => {
  const exchanges: DumpWriteExchange[] = [];
  const { capture, finalize } = createHttpCapture(exchanges);
  const upstream = stubUpstreamSnapshot({ id: 'up_capture' });

  // 1. Dial/transport failure before headers.
  const dialFailure = new Error('dial failed');
  const failedServices = makeTestUpstreamServices({
    fetcher: () => async () => { throw dialFailure; },
    capture,
  });
  await expect(runPipeline(
    sendHttpPipeline,
    {
      upstream,
      'outbound.http.url': 'https://a.test/v1/chat',
      'outbound.http.method': 'POST',
      'outbound.http.headers': [['authorization', secret('Bearer s1')]],
      'outbound.http.body': { kind: 'none' },
    },
    failedServices,
  )).rejects.toBe(dialFailure);
  expect(exchanges[0]?.request.headers).toEqual([['authorization', '[redacted]']]);
  expect(exchanges[0]?.error).toContain('dial failed');
  expect(exchanges[0]?.response).toBeNull();

  // 2. Partial streaming response followed by socket failure.
  const streamFailure = new Error('socket reset');
  let pulled = false;
  const brokenStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled) controller.error(streamFailure);
      else { pulled = true; controller.enqueue(utf8('data: partial\n')); }
    },
  }, { highWaterMark: 0 });
  const partialServices = makeTestUpstreamServices({
    fetcher: () => async () => new Response(brokenStream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    capture,
  });
  let observedPartialError: HttpTransportFailure | null = null;
  await runPipeline(
    sendHttpPipeline,
    {
      upstream,
      'outbound.http.url': 'https://b.test/v1/chat',
      'outbound.http.method': 'POST',
      'outbound.http.headers': [],
      'outbound.http.body': { kind: 'json', value: { ok: true } },
    },
    partialServices,
    {
      onResponse: async (res, host) => {
        expect(res['outbound.http.response'].ok).toBe(true);
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const chunk of host.open(res['outbound.http.response'].value.body)) {
          if (!chunk.ok) observedPartialError = chunk.error;
        }
      },
    },
  );
  expect(observedPartialError).toEqual({ kind: 'transport', error: streamFailure });
  expect(exchanges[1]?.response).toMatchObject({
    status: 200,
    complete: false,
  });
  expect(exchanges[1]?.response?.error).toContain('socket reset');

  // 3. Binary bytes captured without lossy UTF-8 decoding.
  const binaryServices = makeTestUpstreamServices({
    fetcher: () => async () => new Response(new Uint8Array([255, 128]), {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    }),
    capture,
  });
  let binaryChunksOk = false;
  await runPipeline(
    sendHttpPipeline,
    {
      upstream,
      'outbound.http.url': 'https://c.test/bin',
      'outbound.http.method': 'GET',
      'outbound.http.headers': [],
      'outbound.http.body': { kind: 'none' },
    },
    binaryServices,
    {
      onResponse: async (res, host) => {
        expect(res['outbound.http.response'].ok).toBe(true);
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const chunk of host.open(res['outbound.http.response'].value.body)) {
          expect(chunk.ok).toBe(true);
          binaryChunksOk = true;
        }
      },
    },
  );
  expect(binaryChunksOk).toBe(true);
  await finalize();
  expect(bodyText(exchanges[1]?.request.body)).toBe('{"ok":true}');
  expect(bodyText(exchanges[1]?.response?.body)).toBe('data: partial\n');
  expect(exchanges[2]?.response).toMatchObject({ status: 200, complete: true });
  expect(Array.from(bodyBytes(exchanges[2]?.response?.body))).toEqual([255, 128]);
});

test('streams ReplayableBody request capture and validates wire encoding in one pass', async () => {
  const exchanges: DumpWriteExchange[] = [];
  const { capture, finalize } = createHttpCapture(exchanges);
  const upstream = stubUpstreamSnapshot({ id: 'up_stream_capture' });

  let sawReplayableJson = false;
  let wireJsonText = '';
  const jsonPayload = { model: 'gpt-5', text: 'hello 🌍 '.repeat(500) };
  await runPipeline(
    sendHttpPipeline,
    {
      upstream,
      'outbound.http.url': 'https://stream.test/v1/json',
      'outbound.http.method': 'POST',
      'outbound.http.headers': [],
      'outbound.http.body': { kind: 'json', value: jsonPayload },
    },
    makeTestUpstreamServices({
      fetcher: () => async (_url, init) => {
        const body = init.body as { contentLength?: unknown; open?: () => ReadableStream<Uint8Array> } | undefined;
        sawReplayableJson = typeof body?.contentLength === 'number' && typeof body.open === 'function';
        if (typeof body?.open === 'function') {
          wireJsonText = await new Response(body.open()).text();
        }
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      },
      capture,
    }),
    {
      onResponse: async (res, host) => {
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const _chunk of host.open(res['outbound.http.response'].value.body)) { /* drain */ }
      },
    },
  );

  // Streaming binary request with a lying text/plain content-type falls back to base64.
  const binaryRecorder = capture({
    upstreamId: 'up_stream_capture',
    url: 'https://stream.test/v1/bin',
    method: 'POST',
    headers: [['content-type', 'text/plain']],
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0x80]));
        controller.enqueue(new Uint8Array([0x01, 0x02, 0x03]));
        controller.close();
      },
    }),
  });
  binaryRecorder.finish();

  // Streaming request body error does not cause an unhandled rejection and records the error.
  const streamErr = new Error('request stream broke');
  const failingRecorder = capture({
    upstreamId: 'up_stream_capture',
    url: 'https://stream.test/v1/fail',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(streamErr);
      },
    }),
  });
  failingRecorder.finish();

  await finalize();

  expect(sawReplayableJson).toBe(true);
  expect(wireJsonText).toBe(JSON.stringify(jsonPayload));
  expect(bodyText(exchanges[0]?.request.body)).toBe(wireJsonText);
  expect(exchanges[0]?.request.body.encoding).toBe('utf8');
  expect(Array.from(bodyBytes(exchanges[1]?.request.body))).toEqual([0xff, 0x80, 0x01, 0x02, 0x03]);
  expect(exchanges[1]?.request.body.encoding).toBe('base64');
  expect(exchanges[2]?.error).toContain('request stream broke');
});

test('spills large streamed request and response bodies directly to gzipped blobs via DumpSpillSession', async () => {
  const stored = new Map<string, Uint8Array>();
  let nextIndex = 0;
  const session = createDumpSpillSession({
    spillThresholdBytes: 32,
    allocateRequestSpill: null,
    allocateBlobSpill: () => {
      const blobIndex = nextIndex;
      nextIndex += 1;
      const fileKey = `blob-${blobIndex}.gz`;
      return {
        fileKey,
        blobIndex,
        start: async rawStream => {
          stored.set(fileKey, await readStreamBytes(rawStream.pipeThrough(createGzipTransform())));
        },
      };
    },
  });

  const exchanges: DumpWriteExchange[] = [];
  const { capture, finalize } = createHttpCapture(exchanges, session);

  const reqPayload = `{"msg":"${'alpha-'.repeat(20)}"}`;
  const respPayload = `data: ${'beta-'.repeat(20)}\n\n`;
  const recorder = capture({
    upstreamId: 'up_spill',
    url: 'https://spill.test/v1/responses',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = utf8(reqPayload);
        controller.enqueue(bytes.subarray(0, 20));
        controller.enqueue(bytes.subarray(20));
        controller.close();
      },
    }),
  });
  recorder.recordResponse({ status: 200, headers: [['content-type', 'text/event-stream']] });
  const respBytes = utf8(respPayload);
  recorder.recordChunk(respBytes.subarray(0, 20));
  recorder.recordChunk(respBytes.subarray(20));
  recorder.finish();

  await finalize();

  const reqBody = exchanges[0]?.request.body;
  const respBody = exchanges[0]?.response?.body;
  expect(reqBody).toMatchObject({ kind: 'spilled', byteLength: utf8(reqPayload).byteLength, encoding: 'utf8' });
  expect(respBody).toMatchObject({ kind: 'spilled', byteLength: respBytes.byteLength, encoding: 'utf8' });
  if (reqBody?.kind !== 'spilled' || respBody?.kind !== 'spilled') throw new Error('expected spilled bodies');
  expect(new Set([reqBody.blobIndex, respBody.blobIndex])).toEqual(new Set([0, 1]));

  const gunzip = async (key: string) => {
    const gz = stored.get(key)!;
    const raw = await readStreamBytes(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(gz); c.close(); },
    }).pipeThrough(createGunzipTransform()));
    return new TextDecoder().decode(raw);
  };
  expect(await gunzip(reqBody.fileKey)).toBe(reqPayload);
  expect(await gunzip(respBody.fileKey)).toBe(respPayload);
});
