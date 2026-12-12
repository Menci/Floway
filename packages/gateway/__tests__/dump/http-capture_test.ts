import { expect, test } from 'vitest';

import { createHttpCapture } from '../../src/dump/http-capture.ts';
import type { DumpCapture } from '../../src/dump/types.ts';
import { compose, optional, required, secret } from '@floway-dev/pipeline';
import { encodeJsonBody } from '@floway-dev/protocols/common';
import {
  createInMemoryImageProcessor,
  runPipeline,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  sendHttpStage,
  upstreamSpace,
  type HttpTransportFailure,
  type UpstreamHttpService,
  type UpstreamServices,
} from '@floway-dev/upstream';

const makeTestUpstreamServices = (http: UpstreamHttpService): UpstreamServices => ({
  ...stubUpstreamServices({ http }),
  imageProcessor: createInMemoryImageProcessor(),
});

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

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
    'outbound.http.raw': required,
    'outbound.http.dialStartedAt': optional,
  },
  stages: [sendHttpStage],
});

test('redacts sealed Secret headers at rest while preserving repeated header line order', () => {
  const exchanges: DumpCapture['exchanges'] = [];
  const capture = createHttpCapture(exchanges);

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
  expect(exchanges[0]?.response?.body).toEqual({ encoding: 'utf8', data: 'data: hello\n\n' });
});

test('defensively copies request and response body buffers so caller mutations cannot corrupt stored dump data', () => {
  const exchanges: DumpCapture['exchanges'] = [];
  const capture = createHttpCapture(exchanges);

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

  expect(exchanges[0]?.request.body).toEqual({ encoding: 'utf8', data: '{"hello":"world"}' });
  expect(exchanges[0]?.response?.body).toEqual({ encoding: 'utf8', data: 'immutable-chunk' });
});

test('integrates with sendHttpStage across success, streaming errors, dial failures, and binary bytes', async () => {
  const exchanges: DumpCapture['exchanges'] = [];
  const capture = createHttpCapture(exchanges);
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
        expect(res['outbound.http.raw'].ok).toBe(true);
        if (!res['outbound.http.raw'].ok || res['outbound.http.raw'].value.body === null) return;
        for await (const chunk of host.open(res['outbound.http.raw'].value.body)) {
          if (!chunk.ok) observedPartialError = chunk.error;
        }
      },
    },
  );
  expect(observedPartialError).toEqual({ kind: 'transport', error: streamFailure });
  expect(exchanges[1]?.response).toMatchObject({
    status: 200,
    complete: false,
    body: { encoding: 'utf8', data: 'data: partial\n' },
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
        expect(res['outbound.http.raw'].ok).toBe(true);
        if (!res['outbound.http.raw'].ok || res['outbound.http.raw'].value.body === null) return;
        for await (const chunk of host.open(res['outbound.http.raw'].value.body)) {
          expect(chunk.ok).toBe(true);
          binaryChunksOk = true;
        }
      },
    },
  );
  expect(binaryChunksOk).toBe(true);
  expect(exchanges[2]?.response).toMatchObject({
    status: 200,
    complete: true,
    body: { encoding: 'base64', data: '/4A=' },
  });
});
