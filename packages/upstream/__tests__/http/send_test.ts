import { describe, expect, test } from 'vitest';

import { sendHttp } from '../../src/http/send.ts';
import type { HttpCaptureRecorder, HttpCaptureRequest } from '../../src/http/types.ts';
import { OAuthRefreshTimeoutError } from '../../src/oauth.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError, isReplayableBody, readReplayableBody } from '@floway-dev/http';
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
      body: { kind: 'text', text: 'payload-bytes' },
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

    expect(await new Response(sent.body).text()).toBe('{"ok":true}');
    expect(captureSpy.events).toEqual(['start', 'response:201']);
  });

  test('streams JSON and multipart bodies as ReplayableBody without capture and materializes once when capture is attached', async () => {
    const multipartParts = [
      { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([9, 8, 7]) } },
      { name: 'model', value: 'whisper-1' },
    ] as const;

    for (const body of [
      { kind: 'json', value: { stream: true, items: [1, 2, 3] } } as const,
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

      const captureSpy = makeCaptureSpy();
      let capturedInitBody: unknown;
      const capturedRes = await sendHttp({
        upstreamId: 'up-capture',
        url: 'https://api.example.test/v1/capture',
        method: 'POST',
        headers: [],
        body,
      }, {
        fetcher: async (_url, init) => {
          capturedInitBody = init.body;
          return new Response('ok', { status: 200 });
        },
        signal: new AbortController().signal,
        capture: captureSpy.capture,
      });

      expect(capturedRes.ok).toBe(true);
      expect(isReplayableBody(capturedInitBody)).toBe(false);
      expect(capturedInitBody).toBeInstanceOf(Uint8Array);
      expect(capturedInitBody).toBe(captureSpy.request?.body);
      if (body.kind === 'json') {
        expect(capturedInitBody).toEqual(textEncoder.encode('{"stream":true,"items":[1,2,3]}'));
      } else if (capturedInitBody instanceof Uint8Array) {
        expect(new TextDecoder().decode(capturedInitBody)).toContain('name="model"\r\n\r\nwhisper-1');
      }
    }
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
});
