import { expect, test } from 'vitest';

import { HttpCapture } from '../../src/dump/http-capture.ts';
import type { FetchResponse, ReplayableBody } from '@floway-dev/http';
import { parseSSEStream } from '@floway-dev/protocols/common';

const utf8 = (text: string) => new TextEncoder().encode(text);

test('captures the serialized provider request and raw malformed SSE before parsing', async () => {
  const capture = new HttpCapture();
  const raw = ': keepalive\r\ndata: {broken json}\r\n\r\ndata: tail\n\n';
  const requestBody = { model: 'resolved-model', messages: [{ role: 'user', content: '上游' }] };
  const fetcher = capture.wrapFetcher(async (url, init) => {
    expect(url).toBe('https://upstream.test/chat');
    expect(new TextDecoder().decode(init.body as Uint8Array)).toBe(JSON.stringify(requestBody));
    return new Response(raw, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'trace' } });
  }, 'upstream-1');
  const response = await fetcher('https://upstream.test/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: utf8(JSON.stringify(requestBody)),
  });
  await expect((async () => { for await (const frame of parseSSEStream(response.body!)) JSON.parse(frame.data); })()).rejects.toThrow();
  expect(capture.exchanges[0]?.request.body).toEqual({ encoding: 'utf8', data: JSON.stringify(requestBody) });
  expect(capture.exchanges[0]?.response?.body).toEqual({ encoding: 'utf8', data: raw });
  expect(capture.exchanges[0]?.response?.headers).toContainEqual(['x-request-id', 'trace']);
  expect(capture.exchanges[0]?.response?.complete).toBe(false);
});

test('captures ReplayableBody even when init.signal is aborted before the underlying fetcher inspects it', async () => {
  const capture = new HttpCapture();
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));
  const payload = utf8('{"ok":true}');
  const replayable: ReplayableBody = {
    contentLength: payload.byteLength,
    open: () => new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(payload);
        streamController.close();
      },
    }),
  };
  let receivedSignalAborted = false;
  let receivedBytes: Uint8Array | null = null;
  const fetcher = capture.wrapFetcher(async (_url, init) => {
    receivedSignalAborted = init.signal?.aborted ?? false;
    receivedBytes = init.body as Uint8Array;
    return new Response('done', { status: 200, headers: { 'content-type': 'text/plain' } });
  }, 'upstream-replay');

  const response = await fetcher('https://upstream.test/replay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: replayable,
    signal: controller.signal,
  });

  expect(await response.text()).toBe('done');
  expect(receivedSignalAborted).toBe(true);
  expect(new TextDecoder().decode(receivedBytes!)).toBe('{"ok":true}');
  expect(capture.exchanges[0]?.request.body).toEqual({ encoding: 'utf8', data: '{"ok":true}' });
});

test('preserves bytes received before a network failure and propagates the original error', async () => {
  const capture = new HttpCapture();
  const failure = new Error('socket reset');
  let pulled = false;
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled) controller.error(failure);
      else { pulled = true; controller.enqueue(utf8('data: partial\n')); }
    },
  }, { highWaterMark: 0 });
  const fetcher = capture.wrapFetcher(async () => new Response(upstream, { headers: { 'content-type': 'text/event-stream' } }), 'u');
  const response = await fetcher('https://upstream.test', {});
  await expect(response.text()).rejects.toBe(failure);
  expect(capture.exchanges[0]?.response).toMatchObject({ body: { encoding: 'utf8', data: 'data: partial\n' }, complete: false });
  expect(capture.exchanges[0]?.response?.error).toContain('socket reset');
});

test('canceling the wrapped response stream marks the capture incomplete and cancels the underlying reader', async () => {
  const capture = new HttpCapture();
  let underlyingCancelled = false;
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(utf8('chunk-1'));
    },
    cancel() {
      underlyingCancelled = true;
    },
  }, { highWaterMark: 0 });
  const fetcher = capture.wrapFetcher(async () => new Response(upstream, { headers: { 'content-type': 'text/plain' } }), 'u');
  const response = await fetcher('https://upstream.test', {});
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe('chunk-1');
  await reader.cancel(new Error('client aborted'));

  expect(underlyingCancelled).toBe(true);
  expect(capture.exchanges[0]?.response).toMatchObject({
    body: { encoding: 'utf8', data: 'chunk-1' },
    complete: false,
  });
  expect(capture.exchanges[0]?.response?.error).toContain('client aborted');
});

test('preserves headerLines and classifyBodyFailure on wrapped responses', async () => {
  const capture = new HttpCapture();
  const customResponse: FetchResponse = Object.assign(
    new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    {
      headerLines: [['X-Custom', 'one'], ['X-Custom', 'two']] as Array<[string, string]>,
      classifyBodyFailure: (cause: unknown) => ({ kind: 'abort' as const, cause }),
    },
  );
  const fetcher = capture.wrapFetcher(async () => customResponse, 'u');
  const response = await fetcher('https://upstream.test', {});
  expect(await response.text()).toBe('ok');
  expect(response.headerLines).toEqual([['X-Custom', 'one'], ['X-Custom', 'two']]);
  const sampleCause = new Error('any');
  expect(response.classifyBodyFailure?.(sampleCause)).toEqual({ kind: 'abort', cause: sampleCause });
  expect(capture.exchanges[0]?.response?.headers).toEqual([['X-Custom', 'one'], ['X-Custom', 'two']]);
});

test('records every retry independently including empty response and dial failure', async () => {
  const capture = new HttpCapture();
  const failure = new Error('dial failed');
  await expect(capture.wrapFetcher(async () => { throw failure; }, 'a')('https://a.test', {})).rejects.toBe(failure);
  const response = await capture.wrapFetcher(async () => new Response('ok', { headers: { 'content-type': 'text/plain' } }), 'b')('https://b.test', {});
  expect(await response.text()).toBe('ok');
  await capture.wrapFetcher(async () => new Response(null, { status: 204 }), 'c')('https://c.test', {});
  expect(capture.exchanges).toHaveLength(3);
  expect(capture.exchanges[0]?.error).toContain('dial failed');
  expect(capture.exchanges[1]?.response).toMatchObject({ complete: true, body: { data: 'ok' } });
  expect(capture.exchanges[2]?.response).toMatchObject({ complete: true, status: 204, body: { data: '' } });
});

test('captures binary bytes without lossy UTF-8 decoding', async () => {
  const capture = new HttpCapture();
  const response = await capture.wrapFetcher(async () => new Response(new Uint8Array([255, 128]), { headers: { 'content-type': 'text/plain' } }), 'u')('https://u.test', {});
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([255, 128]);
  expect(capture.exchanges[0]?.response?.body).toEqual({ encoding: 'base64', data: '/4A=' });
});
