import { describe, expect, test } from 'vitest';

import { readDiagnosticSnippet, readResponseBytes } from '../../src/http/body.ts';
import { sendRawHttp } from '../../src/http/send.ts';
import type { HttpCaptureRequest, HttpExchangeCapture } from '../../src/http/types.ts';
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

const makeCaptureRecorder = () => {
  const events: string[] = [];
  const chunks: Uint8Array[] = [];
  let capturedRequest: HttpCaptureRequest | null = null;

  const capture = (request: HttpCaptureRequest): HttpExchangeCapture => {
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

describe('sendRawHttp', () => {
  test('unwraps Secret headers into multi-line [string, string][] wire headers while keeping capture headers sealed', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenHeaders: unknown;
    let seenBody: Uint8Array | null = null;
    const recorder = makeCaptureRecorder();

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
        capture: recorder.capture,
      },
    });

    const controller = new AbortController();
    const sent = await sendRawHttp({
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

    expect(recorder.request).not.toBeNull();
    expect(recorder.request!.upstreamId).toBe('up-capture');
    expect(recorder.request!.headers[0]?.[0]).toBe('authorization');
    expect(isSecret(recorder.request!.headers[0]?.[1])).toBe(true);
    expect(String(recorder.request!.headers[0]?.[1])).toBe('[REDACTED]');
    expect(recorder.request!.headers.slice(1)).toEqual([
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(recorder.request!.body).toEqual(textEncoder.encode('payload-bytes'));

    const read = await readResponseBytes(sent.body, controller.signal, sent.capture);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(textDecoder.decode(read.bytes)).toBe('{"ok":true}');
    }
    expect(textDecoder.decode(recorder.chunks[0]!)).toBe('{"ok":true}');
    expect(recorder.events).toEqual(['start', 'response:201', 'chunk', 'finish']);
  });

  test('throws immediately on pre-aborted signal without invoking capture or fetcher', async () => {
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

    await expect(sendRawHttp({
      upstream: stubUpstreamSnapshot(),
      url: 'https://api.example.test/v1/aborted',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, { services, signal: controller.signal })).rejects.toBe(abortReason);

    expect(captureCalled).toBe(false);
    expect(fetcherCalled).toBe(false);
  });

  test('cancels capture and rethrows when aborted mid-dial or fetcher throws AbortError', async () => {
    const controller = new AbortController();
    const abortReason = new DOMException('client gone', 'AbortError');
    const recorder = makeCaptureRecorder();

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          controller.abort(abortReason);
          throw abortReason;
        },
        capture: recorder.capture,
      },
    });

    await expect(sendRawHttp({
      upstream: stubUpstreamSnapshot(),
      url: 'https://api.example.test/v1/mid-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, { services, signal: controller.signal })).rejects.toBe(abortReason);

    expect(recorder.events).toEqual(['start', 'cancel:client gone']);
  });

  test('returns { ok: false, error, dialStartedAt } and fails capture on failover transport errors', async () => {
    for (const error of [
      new HttpTransportError(new Error('ECONNRESET')),
      new OAuthRefreshTimeoutError(500),
      new AggregateError([new HttpTransportError(new Error('dns failed'))]),
    ]) {
      const recorder = makeCaptureRecorder();
      const services = stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw error; },
          capture: recorder.capture,
        },
      });

      const result = await sendRawHttp({
        upstream: stubUpstreamSnapshot(),
        url: 'https://api.example.test/v1/failover',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, { services, signal: new AbortController().signal });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe(error);
        expect(typeof result.dialStartedAt).toBe('number');
      }
      expect(recorder.events).toEqual(['start', `fail:${error.message}`]);
    }
  });

  test('fails capture and rethrows non-failover errors (config-stage errors and untagged bugs)', async () => {
    for (const error of [
      new NonFailoverConfigError('invalid proxy key'),
      new TypeError('unexpected internal bug'),
    ]) {
      const recorder = makeCaptureRecorder();
      const services = stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw error; },
          capture: recorder.capture,
        },
      });

      await expect(sendRawHttp({
        upstream: stubUpstreamSnapshot(),
        url: 'https://api.example.test/v1/bug',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, { services, signal: new AbortController().signal })).rejects.toBe(error);

      expect(recorder.events).toEqual(['start', `fail:${error.message}`]);
    }
  });
});

describe('readResponseBytes and readDiagnosticSnippet', () => {
  test('readResponseBytes cancels reader and rethrows on mid-body abort, and returns { ok: false } on non-abort error', async () => {
    const controller = new AbortController();
    const abortReason = new Error('client disconnected');
    let readerCancelled = false;
    const abortRecorder = makeCaptureRecorder();
    const abortCapture = abortRecorder.capture({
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

    await expect(readResponseBytes(abortStream, controller.signal, abortCapture)).rejects.toBe(abortReason);
    expect(readerCancelled).toBe(true);
    expect(abortRecorder.events).toEqual(['start', 'chunk', 'cancel:client disconnected']);

    const errRecorder = makeCaptureRecorder();
    const errCapture = errRecorder.capture({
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

    const readErr = await readResponseBytes(brokenStream, new AbortController().signal, errCapture);
    expect(readErr.ok).toBe(false);
    if (!readErr.ok) {
      expect(readErr.error).toBeInstanceOf(HttpTransportError);
      expect(readErr.error.message).toBe('raw-string-error');
    }
    expect(errRecorder.events).toEqual(['start', 'fail:raw-string-error']);
  });

  test('readDiagnosticSnippet caps reads at maxBytes, cancels remainder immediately, and handles empty and unreadable bodies', async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        chunksPulled += 1;
        ctrl.enqueue(textEncoder.encode('X'.repeat(2048)));
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const recorder = makeCaptureRecorder();
    const capture = recorder.capture({
      upstreamId: 'u',
      url: 'https://example.test',
      method: 'POST',
      headers: [],
      body: undefined,
    });

    const snippet = await readDiagnosticSnippet(endless, new AbortController().signal, capture, 4096, 1024);
    expect(chunksPulled).toBe(2);
    expect(streamCancelled).toBe(true);
    expect(snippet).toBe(`${'X'.repeat(1024)}...[truncated]`);
    expect(recorder.events).toEqual(['start', 'cancel']);

    const emptySnippet = await readDiagnosticSnippet(null, new AbortController().signal);
    expect(emptySnippet).toBe('<empty>');

    const unreadableStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.error(new Error('stream broken'));
      },
    });
    const unreadableSnippet = await readDiagnosticSnippet(unreadableStream, new AbortController().signal);
    expect(unreadableSnippet).toBe('<unreadable>');
  });
});
