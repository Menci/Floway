import { describe, expect, test, vi } from 'vitest';

import { beginCapturedRequestBody, sendHttp } from '../../src/http/send.ts';
import type { HttpCaptureRecorder, HttpCaptureRequest } from '../../src/http/types.ts';
import { OAuthRefreshTimeoutError } from '../../src/oauth.ts';
import {
  HTTP_TRANSPORT_FAILURE,
  HttpBodySourceError,
  HttpTransportError,
  isReplayableBody,
  readReplayableBody,
} from '@floway-dev/http';
import { createLazyText, type LazyTextBlobStore } from '@floway-dev/json-shared';
import { getHeaders, isSecret, secret } from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();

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

    const controller = new AbortController();
    const sent = await sendHttp({
      upstreamId: 'up-capture',
      url: 'https://api.example.test/v1/test',
      method: 'POST',
      headers: [
        ['authorization', secret('Bearer super-secret-token')],
        ['x-multi', 'first'],
        ['x-multi', 'second'],
      ],
      body: { kind: 'json', value: { payload: 'bytes' } },
    }, {
      fetcher: async (url, init) => {
        seenUrl = url;
        seenMethod = init.method ?? '';
        seenHeaders = init.headers;
        seenBody = init.body === undefined || init.body === null
          ? null
          : isReplayableBody(init.body)
            ? await readReplayableBody(init.body)
            : new Uint8Array(await new Response(init.body).arrayBuffer());

        const headers = new Headers();
        headers.set('content-type', 'application/json');
        headers.append('set-cookie', 'a=1; Path=/');
        headers.append('set-cookie', 'b=2; Path=/');
        return new Response(textEncoder.encode('{"ok":true}'), { status: 201, headers });
      },
      signal: controller.signal,
      capture: captureSpy.capture,
    });

    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    expect(typeof sent.dialStartedAt).toBe('number');
    expect(seenUrl).toBe('https://api.example.test/v1/test');
    expect(seenMethod).toBe('POST');
    expect(seenHeaders).toEqual([
      ['authorization', 'Bearer super-secret-token'],
      ['x-multi', 'first'],
      ['x-multi', 'second'],
      ['content-type', 'application/json'],
    ]);
    expect(seenBody).toEqual(textEncoder.encode('{"payload":"bytes"}'));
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
      ['content-type', 'application/json'],
    ]);
    expect(new Uint8Array(await new Response(captureSpy.request!.body as ReadableStream<Uint8Array>).arrayBuffer())).toEqual(textEncoder.encode('{"payload":"bytes"}'));

    expect(await new Response(sent.body).text()).toBe('{"ok":true}');
    expect(captureSpy.events).toEqual(['start', 'response:201']);
  });

  test('streams JSON and multipart bodies as ReplayableBody with and without capture via lockstep tee', async () => {
    const multipartParts = [
      { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([9, 8, 7]) } },
      { name: 'model', value: 'whisper-1' },
    ] as const;

    for (const body of [
      { kind: 'json', value: { stream: true, items: [1, 2, 3], payload: 'x'.repeat(20_000) } } as const,
      { kind: 'multipart', parts: multipartParts } as const,
    ]) {
      let streamingInitBody: unknown;
      const streamingRes = await sendHttp({
        upstreamId: 'up-stream',
        url: 'https://api.example.test/v1/stream',
        method: 'POST',
        headers: [],
        body,
      }, {
        fetcher: async (_url, init) => {
          streamingInitBody = init.body;
          return new Response('ok', { status: 200 });
        },
        signal: new AbortController().signal,
      });

      expect(streamingRes.ok).toBe(true);
      expect(isReplayableBody(streamingInitBody)).toBe(true);
      if (isReplayableBody(streamingInitBody)) {
        const first = await readReplayableBody(streamingInitBody);
        const second = await readReplayableBody(streamingInitBody);
        expect(first.byteLength).toBe(streamingInitBody.contentLength);
        expect(second).toEqual(first);
      }

      const captureChunks: Uint8Array[] = [];
      let captureDone: Promise<void> | null = null;
      let capturedBytesBeforeFetcher = -1;
      let capturedInitBody: unknown;
      let wireBytes: Uint8Array | null = null;

      const capturedRes = await sendHttp({
        upstreamId: 'up-capture',
        url: 'https://api.example.test/v1/capture',
        method: 'POST',
        headers: [],
        body,
      }, {
        fetcher: async (_url, init) => {
          capturedInitBody = init.body;
          // Capture must NOT have eagerly materialized bytes before fetcher opens the wire body.
          capturedBytesBeforeFetcher = captureChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody on wire with capture');
          wireBytes = await readReplayableBody(init.body);
          return new Response('ok', { status: 200 });
        },
        signal: new AbortController().signal,
        capture: request => {
          expect(request.body).toBeInstanceOf(ReadableStream);
          const reader = (request.body as ReadableStream<Uint8Array>).getReader();
          captureDone = (async () => {
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                captureChunks.push(value.slice());
              }
            } finally {
              reader.releaseLock();
            }
          })();
          return {
            recordResponse: () => {},
            recordChunk: () => {},
            finish: () => {},
            cancel: () => {},
            fail: () => {},
          };
        },
      });

      expect(capturedRes.ok).toBe(true);
      expect(isReplayableBody(capturedInitBody)).toBe(true);
      expect(capturedBytesBeforeFetcher).toBe(0);
      await captureDone!;
      const capturedBytes = new Uint8Array(captureChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of captureChunks) {
        capturedBytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      expect(capturedBytes).toEqual(wireBytes);
      if (isReplayableBody(capturedInitBody)) {
        expect(capturedBytes.byteLength).toBe(capturedInitBody.contentLength);
      }
      if (body.kind === 'json') {
        expect(new TextDecoder().decode(capturedBytes)).toBe(JSON.stringify(body.value));
      } else {
        expect(new TextDecoder().decode(capturedBytes)).toContain('name="model"\r\n\r\nwhisper-1');
      }
    }
  });

  test('forwards recorder methods when the response starts during an active upload', async () => {
    class Recorder implements HttpCaptureRecorder {
      readonly chunks: Uint8Array[] = [];
      recordResponse() {}
      recordChunk(chunk: Uint8Array) { this.chunks.push(chunk); }
      finish() {}
      cancel() {}
      fail() {}
    }
    const recorder = new Recorder();
    let captured!: Promise<Uint8Array>;
    const request = beginCapturedRequestBody(({ body }) => {
      if (!(body instanceof ReadableStream)) throw new Error('Expected streaming capture');
      captured = new Response(body).bytes();
      return recorder;
    }, {
      upstreamId: 'partial',
      url: 'https://api.example.test/upload',
      method: 'POST',
      headers: [],
      body: {
        contentLength: 2,
        open: () => new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.of(1));
            controller.enqueue(Uint8Array.of(2));
            controller.close();
          },
        }),
      },
    });

    const reader = request.wireBody.open().getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(1));
    const response = request.onResponseStarted({ status: 200, headers: [] })!;
    response.recordChunk(Uint8Array.of(3));
    response.finish();
    expect(await captured).toEqual(Uint8Array.of(1, 2));
    expect(recorder.chunks).toEqual([Uint8Array.of(3)]);
    await reader.cancel();
  });

  test('tee handles proxy retry re-opens, unopened wire on dial failure, abort cleanup, and unlocked metadata spies', async () => {
    const largeValue = { items: Array.from({ length: 400 }, (_, i) => `item-${i}-${'a'.repeat(40)}`) };
    const expectedJson = JSON.stringify(largeValue);

    // 1. Proxy retry: attempt 1 reads 1 chunk then cancels; attempt 2 reads the full body.
    // Capture still receives the complete body exactly once.
    let retryCapturePromise: Promise<string> | null = null;
    let attempt2Text = '';
    const retryRes = await sendHttp({
      upstreamId: 'up-retry',
      url: 'https://api.example.test/v1/retry',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        const firstReader = init.body.open().getReader();
        const firstChunk = await firstReader.read();
        expect(firstChunk.done).toBe(false);
        await firstReader.cancel(new Error('proxy 1 died mid-upload'));
        firstReader.releaseLock();

        attempt2Text = new TextDecoder().decode(await readReplayableBody(init.body));
        return new Response('ok', { status: 200 });
      },
      signal: new AbortController().signal,
      capture: request => {
        retryCapturePromise = new Response(request.body as ReadableStream<Uint8Array>).text();
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      },
    });
    expect(retryRes.ok).toBe(true);
    expect(attempt2Text).toBe(expectedJson);
    expect(await retryCapturePromise!).toBe(expectedJson);

    // 2. Dial failure before opening wireBody still lets active capture drain the attempted body.
    let dialFailCapturePromise: Promise<string> | null = null;
    const dialErr = new HttpTransportError(new Error('ECONNREFUSED'));
    const dialFailRes = await sendHttp({
      upstreamId: 'up-dial-fail',
      url: 'https://api.example.test/v1/dial-fail',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async () => { throw dialErr; },
      signal: new AbortController().signal,
      capture: request => {
        dialFailCapturePromise = new Response(request.body as ReadableStream<Uint8Array>).text();
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      },
    });
    expect(dialFailRes.ok).toBe(false);
    expect(await dialFailCapturePromise!).toBe(expectedJson);

    // 2b. Fetcher opens wireBody and rejects with a transport error without cancelling the
    // wire stream: capture still detaches cleanly and drains the complete body without hanging.
    let uncancelledFailCapturePromise: Promise<string> | null = null;
    const uncancelledFailErr = new HttpTransportError(new Error('socket reset mid-upload'));
    const uncancelledFailRes = await sendHttp({
      upstreamId: 'up-open-fail',
      url: 'https://api.example.test/v1/open-fail',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        const reader = init.body.open().getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        reader.releaseLock();
        throw uncancelledFailErr;
      },
      signal: new AbortController().signal,
      capture: request => {
        uncancelledFailCapturePromise = new Response(request.body as ReadableStream<Uint8Array>).text();
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      },
    });
    expect(uncancelledFailRes.ok).toBe(false);
    expect(await uncancelledFailCapturePromise!).toBe(expectedJson);

    // 2c. Fetcher opens wireBody (e.g. directFetcher + mocked fetch) and resolves without
    // reading or cancelling wireStream: capture drains immediately, and a late reader on
    // wireStream still receives the complete body.
    let unpulledWireStream: ReadableStream<Uint8Array> | null = null;
    let unpulledCapturePromise: Promise<string> | null = null;
    const unpulledRes = await sendHttp({
      upstreamId: 'up-open-unpulled',
      url: 'https://api.example.test/v1/open-unpulled',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        unpulledWireStream = init.body.open();
        return new Response('ok', { status: 200 });
      },
      signal: new AbortController().signal,
      capture: request => {
        unpulledCapturePromise = new Response(request.body as ReadableStream<Uint8Array>).text();
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      },
    });
    expect(unpulledRes.ok).toBe(true);
    expect(await unpulledCapturePromise!).toBe(expectedJson);
    expect(await new Response(unpulledWireStream!).text()).toBe(expectedJson);

    // 2d. Fetcher pulls one chunk and returns an early response (e.g. 413) without cancelling
    // wireStream: finishing the recorder detaches wire so capture drains the rest cleanly.
    let earlyRespCapturePromise: Promise<string> | null = null;
    const earlyRespRes = await sendHttp({
      upstreamId: 'up-early-resp',
      url: 'https://api.example.test/v1/early-resp',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        const reader = init.body.open().getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        reader.releaseLock();
        return new Response('too large', { status: 413 });
      },
      signal: new AbortController().signal,
      capture: request => {
        earlyRespCapturePromise = new Response(request.body as ReadableStream<Uint8Array>).text();
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      },
    });
    expect(earlyRespRes.ok).toBe(true);
    if (earlyRespRes.ok) {
      earlyRespRes.recorder?.finish();
    }
    expect(await earlyRespCapturePromise!).toBe(expectedJson);

    // 3. Mid-upload abort closes capture cleanly without hanging or leaking rejections.
    const abortController = new AbortController();
    const abortReason = new DOMException('client disconnected', 'AbortError');
    let abortCaptureDone: Promise<Uint8Array> | null = null;
    const abortEvents: string[] = [];
    const abortRes = await sendHttp({
      upstreamId: 'up-abort',
      url: 'https://api.example.test/v1/abort',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        const reader = init.body.open().getReader();
        await reader.read();
        abortController.abort(abortReason);
        reader.releaseLock();
        throw abortReason;
      },
      signal: abortController.signal,
      capture: request => {
        abortCaptureDone = new Response(request.body as ReadableStream<Uint8Array>).arrayBuffer().then(b => new Uint8Array(b));
        return {
          recordResponse: () => { abortEvents.push('response'); },
          recordChunk: () => { abortEvents.push('chunk'); },
          finish: () => { abortEvents.push('finish'); },
          cancel: () => { abortEvents.push('cancel'); },
          fail: () => { abortEvents.push('fail'); },
        };
      },
    });
    expect(abortRes.ok).toBe(false);
    expect(abortEvents).toEqual(['cancel']);
    const partialCaptured = await abortCaptureDone!;
    expect(partialCaptured.byteLength).toBeGreaterThan(0);
    expect(partialCaptured.byteLength).toBeLessThan(expectedJson.length);

    // 4. Metadata-only spy that ignores request.body does not deadlock wire streaming,
    // and reading request.body lazily after sendHttp still yields the complete body.
    const spy = makeCaptureSpy();
    let spyWireText = '';
    const spyRes = await sendHttp({
      upstreamId: 'up-spy',
      url: 'https://api.example.test/v1/spy',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: largeValue },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        spyWireText = new TextDecoder().decode(await readReplayableBody(init.body));
        return new Response('ok', { status: 200 });
      },
      signal: new AbortController().signal,
      capture: spy.capture,
    });
    expect(spyRes.ok).toBe(true);
    expect(spyWireText).toBe(expectedJson);
    expect(spy.request?.body).toBeInstanceOf(ReadableStream);
    expect(await new Response(spy.request!.body as ReadableStream<Uint8Array>).text()).toBe(expectedJson);
  });

  test('returns aborted failure without dialStartedAt on pre-aborted signal without invoking capture or fetcher', async () => {
    const controller = new AbortController();
    const abortReason = new Error('already-aborted');
    controller.abort(abortReason);

    let captureCalled = false;
    let fetcherCalled = false;
    const result = await sendHttp({
      upstreamId: 'test-upstream',
      url: 'https://api.example.test/v1/aborted',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, {
      fetcher: async () => {
        fetcherCalled = true;
        return new Response('never');
      },
      signal: controller.signal,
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
    });

    expect(result).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: abortReason },
    });
    expect('dialStartedAt' in result).toBe(false);
    expect(captureCalled).toBe(false);
    expect(fetcherCalled).toBe(false);
  });

  test('cancels capture and returns aborted failure only when signal.aborted is true, not on stray AbortError', async () => {
    const controller = new AbortController();
    const abortReason = new DOMException('client gone', 'AbortError');
    const captureSpy = makeCaptureSpy();

    const midAbort = await sendHttp({
      upstreamId: 'test-upstream',
      url: 'https://api.example.test/v1/mid-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, {
      fetcher: async () => {
        controller.abort(abortReason);
        throw abortReason;
      },
      signal: controller.signal,
      capture: captureSpy.capture,
    });

    expect(midAbort.ok).toBe(false);
    if (!midAbort.ok) {
      expect(midAbort.error).toEqual({ kind: 'aborted', reason: abortReason });
      expect(typeof midAbort.dialStartedAt).toBe('number');
    }
    expect(captureSpy.events).toEqual(['start', 'cancel:client gone']);

    // A stray untagged AbortError when signal.aborted is false must NOT be classified as aborted.
    const strayAbortError = new DOMException('dial timed out', 'AbortError');
    const straySpy = makeCaptureSpy();
    await expect(sendHttp({
      upstreamId: 'test-upstream',
      url: 'https://api.example.test/v1/stray-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, {
      fetcher: async () => { throw strayAbortError; },
      signal: new AbortController().signal,
      capture: straySpy.capture,
    })).rejects.toBe(strayAbortError);
    expect(straySpy.events).toEqual(['start', 'fail:dial timed out']);

    // A failover-tagged HttpTransportError wrapping an AbortError when signal.aborted is false maps to transport.
    const transportAbortError = new HttpTransportError(strayAbortError);
    const transportSpy = makeCaptureSpy();
    const transportResult = await sendHttp({
      upstreamId: 'test-upstream',
      url: 'https://api.example.test/v1/transport-abort',
      method: 'POST',
      headers: [],
      body: { kind: 'none' },
    }, {
      fetcher: async () => { throw transportAbortError; },
      signal: new AbortController().signal,
      capture: transportSpy.capture,
    });
    expect(transportResult.ok).toBe(false);
    if (!transportResult.ok) {
      expect(transportResult.error).toEqual({ kind: 'transport', error: transportAbortError });
      expect(typeof transportResult.dialStartedAt).toBe('number');
    }
    expect(transportSpy.events).toEqual(['start', `fail:${transportAbortError.message}`]);
  });

  test('returns { ok: false, error: { kind: "transport", error }, dialStartedAt } and fails capture on failover transport errors', async () => {
    for (const error of [
      new HttpTransportError(new Error('ECONNRESET')),
      new OAuthRefreshTimeoutError(500),
      new AggregateError([new HttpTransportError(new Error('dns failed'))]),
    ]) {
      const captureSpy = makeCaptureSpy();
      const result = await sendHttp({
        upstreamId: 'test-upstream',
        url: 'https://api.example.test/v1/failover',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, {
        fetcher: async () => { throw error; },
        signal: new AbortController().signal,
        capture: captureSpy.capture,
      });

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
      await expect(sendHttp({
        upstreamId: 'test-upstream',
        url: 'https://api.example.test/v1/bug',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }, {
        fetcher: async () => { throw error; },
        signal: new AbortController().signal,
        capture: captureSpy.capture,
      })).rejects.toBe(error);

      expect(captureSpy.events).toEqual(['start', `fail:${error.message}`]);
    }
  });

  test('streams LazyText JSON bodies via fileStore.getStream with 0 get() calls and throws without fileStore', async () => {
    const rawText = 'lazy outbound json text';
    const bytes = textEncoder.encode(rawText);
    const lazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'send-lazy-1',
        encoding: 'utf8',
        rawByteLength: bytes.byteLength,
        textByteLength: bytes.byteLength,
        jsonEscapedByteLength: bytes.byteLength,
      },
    }]);

    await expect(sendHttp({
      upstreamId: 'up-lazy-missing-store',
      url: 'https://api.example.test/v1/responses',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: { text: lazy } },
    }, {
      fetcher: async () => new Response('ok'),
      signal: new AbortController().signal,
    })).rejects.toThrow('Cannot serialize LazyText JSON body without a fileStore');

    const getSpy = vi.fn(async (_key: string) => {
      throw new Error('sendHttp must stream via getStream(), not buffer via get()');
    });
    const getStreamSpy = vi.fn(async (key: string): Promise<ReadableStream<Uint8Array> | null> => {
      if (key !== 'send-lazy-1') return null;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 7));
          controller.enqueue(bytes.slice(7));
          controller.close();
        },
      });
    });
    const fileStore: LazyTextBlobStore = { get: getSpy, getStream: getStreamSpy };

    const expectedJson = JSON.stringify({ text: rawText });
    let observedContentLength = -1;
    let getStreamCallsBeforeOpen = -1;
    let sentJson = '';
    const okRes = await sendHttp({
      upstreamId: 'up-lazy-with-store',
      url: 'https://api.example.test/v1/responses',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: { text: lazy } },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected streaming ReplayableBody');
        observedContentLength = init.body.contentLength;
        getStreamCallsBeforeOpen = getStreamSpy.mock.calls.length;
        sentJson = new TextDecoder().decode(await readReplayableBody(init.body));
        return new Response('ok', { status: 200 });
      },
      signal: new AbortController().signal,
      fileStore,
    });
    expect(okRes.ok).toBe(true);
    expect(observedContentLength).toBe(textEncoder.encode(expectedJson).byteLength);
    expect(getStreamCallsBeforeOpen).toBe(0);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(1);
    expect(sentJson).toBe(expectedJson);
  });

  test('panics with unwrapped HttpBodySourceError (never HttpTransportFailure) and aborts capture on missing blob or Undici-wrapped body source error', async () => {
    const bytes = textEncoder.encode('missing-blob-payload');
    const lazy = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'send-lazy-missing',
        encoding: 'utf8',
        rawByteLength: bytes.byteLength,
        textByteLength: bytes.byteLength,
        jsonEscapedByteLength: bytes.byteLength,
      },
    }]);

    const missingStore: LazyTextBlobStore = {
      get: async () => null,
      getStream: async () => null,
    };

    // 1. Direct streaming read failure inside fetcher (e.g. fetchOnStream) with active locked capture.
    const captureEvents: string[] = [];
    let capturePromise: Promise<unknown> | null = null;
    const directErr = await sendHttp({
      upstreamId: 'up-lazy-panic-direct',
      url: 'https://api.example.test/v1/responses',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: { text: lazy } },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        await readReplayableBody(init.body);
        return new Response('unreachable');
      },
      signal: new AbortController().signal,
      fileStore: missingStore,
      capture: request => {
        captureEvents.push('start');
        capturePromise = new Response(request.body as ReadableStream<Uint8Array>).text().catch((e: unknown) => e);
        return {
          recordResponse: () => { captureEvents.push('response'); },
          recordChunk: () => { captureEvents.push('chunk'); },
          finish: () => { captureEvents.push('finish'); },
          cancel: () => { captureEvents.push('cancel'); },
          fail: error => { captureEvents.push(`fail:${error instanceof Error ? error.name : String(error)}`); },
        };
      },
    }).catch((e: unknown) => e);

    expect(directErr).toBeInstanceOf(HttpBodySourceError);
    expect((directErr as Error).message).toContain('send-lazy-missing');
    expect(captureEvents).toEqual(['start', 'fail:HttpBodySourceError']);
    expect(await capturePromise!).toBe(directErr);

    // 2. Undici-wrapped `TypeError('fetch failed', { cause: HttpBodySourceError })` unwraps and panics instead of failover.
    const undiciEvents: string[] = [];
    const undiciErr = await sendHttp({
      upstreamId: 'up-lazy-panic-undici',
      url: 'https://api.example.test/v1/responses',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: { text: lazy } },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        try {
          await readReplayableBody(init.body);
        } catch (cause) {
          throw new TypeError('fetch failed', { cause });
        }
        return new Response('unreachable');
      },
      signal: new AbortController().signal,
      fileStore: missingStore,
      capture: () => {
        undiciEvents.push('start');
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: error => { undiciEvents.push(`fail:${error instanceof Error ? error.name : String(error)}`); },
        };
      },
    }).catch((e: unknown) => e);

    expect(undiciErr).toBeInstanceOf(HttpBodySourceError);
    expect((undiciErr as Error).message).toContain('send-lazy-missing');
    expect(undiciEvents).toEqual(['start', 'fail:HttpBodySourceError']);

    // 3. Non-lockstep body-source failure: Attempt 1 detaches wire while capture drains Attempt 1's stream,
    //    then Attempt 2's fresh open() hits HttpBodySourceError -> capture must error (not close cleanly truncated).
    let openCalls = 0;
    let attempt1StreamCancelled = false;
    const flakyStore: LazyTextBlobStore = {
      get: async () => null,
      getStream: async () => {
        openCalls += 1;
        if (openCalls === 1) {
          let emittedFirst = false;
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (!emittedFirst) {
                emittedFirst = true;
                controller.enqueue(bytes.slice(0, 4));
                return;
              }
              await new Promise(() => {});
            },
            cancel() {
              attempt1StreamCancelled = true;
            },
          }, { highWaterMark: 0 });
        }
        return null;
      },
    };
    const retryEvents: string[] = [];
    let retryCaptureOutcome: Promise<unknown> | null = null;
    const retryErr = await sendHttp({
      upstreamId: 'up-lazy-panic-retry',
      url: 'https://api.example.test/v1/responses',
      method: 'POST',
      headers: [],
      body: { kind: 'json', value: { text: lazy } },
    }, {
      fetcher: async (_url, init) => {
        if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
        // Attempt 1 pulls one chunk then cancels wire (e.g. proxy 1 drops mid-upload).
        const r1 = init.body.open().getReader();
        const first = await r1.read();
        expect(first.done).toBe(false);
        await r1.cancel(new Error('proxy 1 died'));
        r1.releaseLock();

        // Attempt 2 opens a fresh stream which fails with HttpBodySourceError.
        await readReplayableBody(init.body);
        return new Response('unreachable');
      },
      signal: new AbortController().signal,
      fileStore: flakyStore,
      capture: request => {
        retryEvents.push('start');
        retryCaptureOutcome = new Response(request.body as ReadableStream<Uint8Array>).text().catch((e: unknown) => e);
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: error => { retryEvents.push(`fail:${error instanceof Error ? error.name : String(error)}`); },
        };
      },
    }).catch((e: unknown) => e);

    expect(retryErr).toBeInstanceOf(HttpBodySourceError);
    expect(retryEvents).toEqual(['start', 'fail:HttpBodySourceError']);
    expect(await retryCaptureOutcome!).toBe(retryErr);
    expect(attempt1StreamCancelled).toBe(true);
  });
});
