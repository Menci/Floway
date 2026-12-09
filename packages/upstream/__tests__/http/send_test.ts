import { describe, expect, test } from 'vitest';

import { readResponseBytes } from '../../src/http/body.ts';
import { sendHttp } from '../../src/http/send.ts';
import type { HttpCaptureRecorder, HttpCaptureRequest } from '../../src/http/types.ts';
import { OAuthRefreshTimeoutError } from '../../src/oauth.ts';
import { stubUpstreamServices, stubUpstreamSnapshot } from '../pipeline/helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError } from '@floway-dev/http';
import { getHeaders, isSecret, secret } from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class NonFailoverConfigError extends Error {
  override readonly name = 'NonFailoverConfigError';
  readonly [HTTP_TRANSPORT_FAILURE] = false;
}

const makeCaptureSpy = () => {
  const events: string[] = [];
  const chunks: Uint8Array[] = [];
  let capturedRequest: HttpCaptureRequest | null = null;

  const capture = (request: HttpCaptureRequest): HttpCaptureRecorder => {
    capturedRequest = request;
    events.push('start');
    return {
      recordResponse: head => { events.push(`response:${head.status}`); },
      recordChunk: chunk => { chunks.push(chunk.slice()); events.push('chunk'); },
      finish: () => { events.push('finish'); },
      cancel: reason => {
        events.push(reason === undefined ? 'cancel' : `cancel:${reason instanceof Error ? reason.message : String(reason)}`);
      },
      fail: error => { events.push(`fail:${error instanceof Error ? error.message : String(error)}`); },
    };
  };

  return {
    capture,
    events,
    chunks,
    get request() { return capturedRequest; },
  };
};

describe('sendHttp', () => {
  test('unwraps Secret headers into multi-line [string, string][] wire headers while keeping capture headers sealed', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenHeaders: unknown;
    let seenBody: Uint8Array | null = null;
    const captureSpy = makeCaptureSpy();

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async (url, init) => {
          seenUrl = url;
          seenMethod = init.method ?? '';
          seenHeaders = init.headers;
          seenBody = init.body === undefined || init.body === null
            ? null
            : new Uint8Array(await new Response(init.body).arrayBuffer());

          const headers = new Headers();
          headers.set('content-type', 'application/json');
          headers.append('set-cookie', 'a=1; Path=/');
          headers.append('set-cookie', 'b=2; Path=/');
          return new Response(textEncoder.encode('{"ok":true}'), { status: 201, headers });
        },
        capture: captureSpy.capture,
      },
    });

    const controller = new AbortController();
    const sent = await sendHttp({
      upstream: stubUpstreamSnapshot({ id: 'up-capture', version: 3 }),
      url: 'https://api.example.test/v1/test',
      method: 'POST',
      headers: [
        ['authorization', secret('Bearer super-secret-token')],
        ['x-multi', 'first'],
        ['x-multi', 'second'],
      ],
      body: { kind: 'text', text: 'payload-bytes' },
    }, { services, signal: controller.signal });

    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    expect(typeof sent.dialStartedAt).toBe('number');
    expect(seenUrl).toBe('https://api.example.test/v1/test');
    expect(seenMethod).toBe('POST');
    expect(seenHeaders).toEqual([
      ['authorization', 'Bearer super-secret-token'],
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(seenBody).toEqual(textEncoder.encode('payload-bytes'));
    expect(sent.head.status).toBe(201);
    expect(getHeaders(sent.head.headers, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);

    expect(captureSpy.request).not.toBeNull();
    expect(captureSpy.request!.upstreamId).toBe('up-capture');
    expect(captureSpy.request!.headers[0]?.[0]).toBe('authorization');
    expect(isSecret(captureSpy.request!.headers[0]?.[1])).toBe(true);
    expect(String(captureSpy.request!.headers[0]?.[1])).toBe('[REDACTED]');
    expect(captureSpy.request!.headers.slice(1)).toEqual([
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(captureSpy.request!.body).toEqual(textEncoder.encode('payload-bytes'));

    const read = await readResponseBytes(sent.body, controller.signal, sent.recorder);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(textDecoder.decode(read.value)).toBe('{"ok":true}');
    }
    expect(textDecoder.decode(captureSpy.chunks[0]!)).toBe('{"ok":true}');
    expect(captureSpy.events).toEqual(['start', 'response:201', 'chunk', 'finish']);
  });

  test('returns aborted failure without dialStartedAt on pre-aborted signal without invoking capture or fetcher', async () => {
    const controller = new AbortController();
    const abortReason = new Error('already-aborted');
    controller.abort(abortReason);

    let captureCalled = false;
    let fetcherCalled = false;
    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          fetcherCalled = true;
          return new Response('never');
        },
        capture: () => {
          captureCalled = true;
          return {
            recordResponse: () => {},
            recordChunk: () => {},
            finish: () => {},
            cancel: () => {},
            fail: () => {},
          };
        },
      },
    });

    const result = await sendHttp({
      upstream: stubUpstreamSnapshot(),
      url: 'https://api.example.test/v1/aborted',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, { services, signal: controller.signal });

    expect(result).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: abortReason },
    });
    expect('dialStartedAt' in result).toBe(false);
    expect(captureCalled).toBe(false);
    expect(fetcherCalled).toBe(false);
  });

  test('cancels capture and returns aborted failure with dialStartedAt when aborted mid-dial or fetcher throws AbortError', async () => {
    const controller = new AbortController();
    const abortReason = new DOMException('client gone', 'AbortError');
    const captureSpy = makeCaptureSpy();

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          controller.abort(abortReason);
          throw abortReason;
        },
        capture: captureSpy.capture,
      },
    });

    const midAbort = await sendHttp({
      upstream: stubUpstreamSnapshot(),
      url: 'https://api.example.test/v1/mid-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, { services, signal: controller.signal });

    expect(midAbort.ok).toBe(false);
    if (!midAbort.ok) {
      expect(midAbort.error).toEqual({ kind: 'aborted', reason: abortReason });
      expect(typeof midAbort.dialStartedAt).toBe('number');
    }
    expect(captureSpy.events).toEqual(['start', 'cancel:client gone']);

    const fetcherAbortError = new DOMException('dial timed out', 'AbortError');
    const fetcherAbortSpy = makeCaptureSpy();
    const fetcherAbortResult = await sendHttp({
      upstream: stubUpstreamSnapshot(),
      url: 'https://api.example.test/v1/fetcher-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, {
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw fetcherAbortError; },
          capture: fetcherAbortSpy.capture,
        },
      }),
      signal: new AbortController().signal,
    });

    expect(fetcherAbortResult.ok).toBe(false);
    if (!fetcherAbortResult.ok) {
      expect(fetcherAbortResult.error).toEqual({ kind: 'aborted', reason: fetcherAbortError });
      expect(typeof fetcherAbortResult.dialStartedAt).toBe('number');
    }
    expect(fetcherAbortSpy.events).toEqual(['start', 'cancel:dial timed out']);
  });

  test('returns { ok: false, error: { kind: "transport", error }, dialStartedAt } and fails capture on failover transport errors', async () => {
    for (const error of [
      new HttpTransportError(new Error('ECONNRESET')),
      new OAuthRefreshTimeoutError(500),
      new AggregateError([new HttpTransportError(new Error('dns failed'))]),
    ]) {
      const captureSpy = makeCaptureSpy();
      const services = stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw error; },
          capture: captureSpy.capture,
        },
      });

      const result = await sendHttp({
        upstream: stubUpstreamSnapshot(),
        url: 'https://api.example.test/v1/failover',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, { services, signal: new AbortController().signal });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toEqual({ kind: 'transport', error });
        if (result.error.kind === 'transport') {
          expect(result.error.error).toBe(error);
        }
        expect(typeof result.dialStartedAt).toBe('number');
      }
      expect(captureSpy.events).toEqual(['start', `fail:${error.message}`]);
    }
  });

  test('fails capture and rethrows non-failover errors (config-stage errors and untagged bugs)', async () => {
    for (const error of [
      new NonFailoverConfigError('invalid proxy key'),
      new TypeError('unexpected internal bug'),
    ]) {
      const captureSpy = makeCaptureSpy();
      const services = stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw error; },
          capture: captureSpy.capture,
        },
      });

      await expect(sendHttp({
        upstream: stubUpstreamSnapshot(),
        url: 'https://api.example.test/v1/bug',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, { services, signal: new AbortController().signal })).rejects.toBe(error);

      expect(captureSpy.events).toEqual(['start', `fail:${error.message}`]);
    }
  });
});

describe('readResponseBytes', () => {
  test('returns ok empty bytes for null body and aborted Result without throwing on pre-aborted signal', async () => {
    const nullSpy = makeCaptureSpy();
    const nullRecorder = nullSpy.capture({
      upstreamId: 'u',
      url: 'https://example.test',
      method: 'POST',
      headers: [],
      body: undefined,
    });
    const emptyRead = await readResponseBytes(null, new AbortController().signal, nullRecorder);
    expect(emptyRead.ok).toBe(true);
    if (emptyRead.ok) {
      expect(emptyRead.value).toEqual(new Uint8Array(0));
    }
    expect(nullSpy.events).toEqual(['start', 'finish']);

    const controller = new AbortController();
    const abortReason = new Error('pre-aborted');
    controller.abort(abortReason);
    let preCancelled = false;
    const preSpy = makeCaptureSpy();
    const preRecorder = preSpy.capture({
      upstreamId: 'u',
      url: 'https://example.test',
      method: 'POST',
      headers: [],
      body: undefined,
    });
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        preCancelled = true;
      },
    });

    const preAborted = await readResponseBytes(stream, controller.signal, preRecorder);
    expect(preAborted).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: abortReason },
    });
    expect(preCancelled).toBe(true);
    expect(preSpy.events).toEqual(['start', 'cancel:pre-aborted']);
  });

  test('cancels reader and returns aborted Result on mid-body abort, and returns transport Result on non-abort error', async () => {
    const controller = new AbortController();
    const abortReason = new Error('client disconnected');
    let readerCancelled = false;
    const abortSpy = makeCaptureSpy();
    const abortRecorder = abortSpy.capture({
      upstreamId: 'u',
      url: 'https://example.test',
      method: 'POST',
      headers: [],
      body: undefined,
    });

    let pulls = 0;
    const abortStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls += 1;
        if (pulls === 1) {
          ctrl.enqueue(textEncoder.encode('partial'));
          queueMicrotask(() => controller.abort(abortReason));
        }
      },
      cancel() {
        readerCancelled = true;
      },
    });

    const abortRead = await readResponseBytes(abortStream, controller.signal, abortRecorder);
    expect(abortRead).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: abortReason },
    });
    expect(readerCancelled).toBe(true);
    expect(abortSpy.events).toEqual(['start', 'chunk', 'cancel:client disconnected']);

    const errSpy = makeCaptureSpy();
    const errRecorder = errSpy.capture({
      upstreamId: 'u',
      url: 'https://example.test',
      method: 'POST',
      headers: [],
      body: undefined,
    });
    const brokenStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.error('raw-string-error');
      },
    });

    const readErr = await readResponseBytes(brokenStream, new AbortController().signal, errRecorder);
    expect(readErr.ok).toBe(false);
    if (!readErr.ok) {
      expect(readErr.error.kind).toBe('transport');
      if (readErr.error.kind === 'transport') {
        expect(readErr.error.error).toBeInstanceOf(HttpTransportError);
        expect(readErr.error.error.message).toBe('raw-string-error');
      }
    }
    expect(errSpy.events).toEqual(['start', 'fail:raw-string-error']);

    const socketError = new Error('ECONNRESET');
    const errorStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.error(socketError);
      },
    });
    const readSocketErr = await readResponseBytes(errorStream, new AbortController().signal);
    expect(readSocketErr).toEqual({
      ok: false,
      error: { kind: 'transport', error: socketError },
    });
    if (!readSocketErr.ok && readSocketErr.error.kind === 'transport') {
      expect(readSocketErr.error.error).toBe(socketError);
    }
  });
});
