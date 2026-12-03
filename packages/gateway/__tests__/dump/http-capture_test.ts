import { expect, test } from 'vitest';

import { HttpCapture } from '../../src/dump/http-capture.ts';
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

test('clean early protocol completion keeps complete: true and error: null after subsequent abort cancel', async () => {
  const capture = new HttpCapture();
  const rawDone = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  // Keep-alive socket stays open after emitting [DONE] until cancelled.
  const openKeepAlive = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(utf8(rawDone));
    },
  });
  const fetcher = capture.wrapFetcher(
    async () => new Response(openKeepAlive, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-keepalive',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: utf8('{}') });
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);

  // Protocol consumer saw [DONE] and marks the capture logically complete,
  // then host tears down the lingering keep-alive socket with an AbortError.
  capture.markComplete();
  await reader.cancel(new DOMException('The operation was aborted.', 'AbortError'));

  expect(capture.exchanges[0]?.response).toMatchObject({
    complete: true,
    error: null,
    body: { encoding: 'utf8', data: rawDone },
  });
});

test('marking logical completion clears a teardown cancel that raced ahead of markComplete', async () => {
  const capture = new HttpCapture();
  const rawDone = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const openKeepAlive = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(utf8(rawDone));
    },
  });
  const fetcher = capture.wrapFetcher(
    async () => new Response(openKeepAlive, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-anthropic',
  );
  const response = await fetcher('https://upstream.test/v1/messages', { method: 'POST', body: utf8('{}') });
  const reader = response.body!.getReader();
  await reader.read();

  // Host aborts tail drain first, then completion finalization runs.
  await reader.cancel(new DOMException('The operation was aborted.', 'AbortError'));
  capture.markComplete();

  expect(capture.exchanges[0]?.response).toMatchObject({
    complete: true,
    error: null,
    body: { encoding: 'utf8', data: rawDone },
  });
});

test('genuine mid-stream cancel without markComplete records complete: false and cancel error', async () => {
  const capture = new HttpCapture();
  const openStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(utf8('data: partial\n\n'));
    },
  });
  const fetcher = capture.wrapFetcher(
    async () => new Response(openStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-midstream',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: utf8('{}') });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel(new DOMException('client disconnected', 'AbortError'));

  expect(capture.exchanges[0]?.response?.complete).toBe(false);
  expect(capture.exchanges[0]?.response?.error).toContain('client disconnected');
});

test('unmarked pre-completion TCP RST keeps complete: false and error text', async () => {
  const capture = new HttpCapture();
  const failure = new Error('socket reset');
  let sent = false;
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(utf8('data: chunk\n\n'));
        return;
      }
      controller.error(failure);
    },
  }, { highWaterMark: 0 });
  const fetcher = capture.wrapFetcher(
    async () => new Response(failing, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-broken',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', {});
  await expect(response.text()).rejects.toBe(failure);

  expect(capture.exchanges[0]?.response?.complete).toBe(false);
  expect(capture.exchanges[0]?.response?.error).toContain('socket reset');
});

test('pull hitting AbortError when signal is aborted or post-[DONE] TCP RST before markComplete still yields complete: true, error: null once marked', async () => {
  // Race A: host abort fires init.signal and inner reader.read() rejects with AbortError before markComplete().
  const captureA = new HttpCapture();
  const abortController = new AbortController();
  const rawDoneA = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  let sentA = false;
  const abortingStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentA) {
        sentA = true;
        controller.enqueue(utf8(rawDoneA));
        return;
      }
      return new Promise<void>((_resolve, reject) => {
        if (abortController.signal.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        abortController.signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      });
    },
  }, { highWaterMark: 0 });
  const fetcherA = captureA.wrapFetcher(
    async () => new Response(abortingStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-race-a',
  );
  const responseA = await fetcherA('https://upstream.test/v1/messages', {
    method: 'POST',
    body: utf8('{}'),
    signal: abortController.signal,
  });
  const readerA = responseA.body!.getReader();
  await readerA.read();
  const secondReadA = readerA.read();
  abortController.abort();
  await expect(secondReadA).rejects.toThrow();

  // Before markComplete, aborted mid-stream records incomplete with cancel error.
  expect(captureA.exchanges[0]?.response?.complete).toBe(false);
  expect(captureA.exchanges[0]?.response?.error).toContain('aborted');

  // Once protocol completion marks the exchange complete, snapshot clears post-protocol error.
  captureA.markComplete();
  expect(captureA.exchanges[0]?.response).toMatchObject({
    complete: true,
    error: null,
    body: { encoding: 'utf8', data: rawDoneA },
  });

  // Race B: queued TCP RST arrives after [DONE] before markComplete() runs.
  const captureB = new HttpCapture();
  const rawDoneB = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const resetError = new Error('ECONNRESET after [DONE]');
  let sentB = false;
  const rstStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentB) {
        sentB = true;
        controller.enqueue(utf8(rawDoneB));
        return;
      }
      controller.error(resetError);
    },
  }, { highWaterMark: 0 });
  const fetcherB = captureB.wrapFetcher(
    async () => new Response(rstStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-race-b',
  );
  const responseB = await fetcherB('https://upstream.test/v1/chat/completions', { method: 'POST', body: utf8('{}') });
  const readerB = responseB.body!.getReader();
  await readerB.read();
  await expect(readerB.read()).rejects.toBe(resetError);
  captureB.markComplete();

  expect(captureB.exchanges[0]?.response).toMatchObject({
    complete: true,
    error: null,
    body: { encoding: 'utf8', data: rawDoneB },
  });
});

test('cancelling a captured response with null-prototype or throwing reason still cancels inner reader and releases lock', async () => {
  const capture = new HttpCapture();
  let innerCancelled = false;
  const openStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(utf8('data: chunk\n\n'));
    },
    cancel() {
      innerCancelled = true;
    },
  });
  const fetcher = capture.wrapFetcher(
    async () => new Response(openStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-null-cancel',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: utf8('{}') });
  const reader = response.body!.getReader();
  await reader.read();

  const nullProtoReason = Object.create(null) as Record<string, unknown>;
  nullProtoReason.code = 'abort';
  await expect(reader.cancel(nullProtoReason)).resolves.toBeUndefined();

  expect(innerCancelled).toBe(true);
  expect(openStream.locked).toBe(false);
  expect(capture.exchanges[0]?.response?.complete).toBe(false);
  expect(capture.exchanges[0]?.response?.error).toBe('[object Object]');
});

test('transport read error after markComplete preserves complete: true and error: null', async () => {
  const capture = new HttpCapture();
  const rawDone = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const resetError = new Error('TCP reset on idle keep-alive');
  let sent = false;
  const keepAliveReset = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(utf8(rawDone));
        return;
      }
      controller.error(resetError);
    },
  }, { highWaterMark: 0 });
  const fetcher = capture.wrapFetcher(
    async () => new Response(keepAliveReset, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'upstream-keepalive-rst',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: utf8('{}') });
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);

  capture.markComplete();
  await expect(reader.read()).rejects.toBe(resetError);

  expect(capture.exchanges[0]?.response).toMatchObject({
    complete: true,
    error: null,
    body: { encoding: 'utf8', data: rawDone },
  });
});
