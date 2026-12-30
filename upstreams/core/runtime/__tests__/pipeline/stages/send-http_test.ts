import { describe, expect, test } from 'vitest';

import type { HttpCaptureRecorder, HttpTransportFailure } from '../../../src/http/types.ts';
import type { OutboundHttpResponse } from '../../../src/pipeline/http.ts';
import { upstreamSpace } from '../../../src/pipeline/space.ts';
import { sendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  runTerminalStage,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError, isReplayableBody, readReplayableBody } from '@floway-dev/http';
import { compose, defineStep, getHeader, getHeaders, isStream, optional, required, type Result } from '@floway-dev/pipeline';
import { toUpstreamSnapshot } from '@floway-dev/upstream-shared';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class NonFailoverConfigError extends Error {
  override readonly name = 'NonFailoverConfigError';
  readonly [HTTP_TRANSPORT_FAILURE] = false;
}

const SEND_HTTP_REQUEST_SPEC = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
  upstream: required,
} as const;

const SEND_HTTP_RESPONSE_SPEC = {
  'outbound.http.response': required,
  'outbound.dialStartedAt': optional,
} as const;

describe('sendHttpStage', () => {
  test('dials outbound.http.* request into outbound.http.response + dialStartedAt and hands off claimed body without double-cancelling', async () => {
    expect(sendHttpStage.name).toBe('upstream:send-http');

    const captureEvents: string[] = [];
    let seenUrl = '';
    let seenMethod = '';
    let seenBody = '';
    let readText = '';

    const run = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot({ id: 'up-send' }),
        'outbound.http.url': 'https://api.example.test/v1/echo',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [['x-client', 'floway']],
        'outbound.http.body': { kind: 'json', value: { ping: true } },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async (url, init) => {
            seenUrl = url;
            seenMethod = init.method ?? '';
            seenBody = init.body === undefined || init.body === null
              ? ''
              : isReplayableBody(init.body)
                ? textDecoder.decode(await readReplayableBody(init.body))
                : await new Response(init.body).text();
            const headers = new Headers();
            headers.set('content-type', 'application/json');
            headers.append('set-cookie', 'a=1');
            headers.append('set-cookie', 'b=2');
            return new Response(textEncoder.encode('{"pong":true}'), { status: 201, headers });
          },
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { captureEvents.push(`response:${head.status}`); },
            recordChunk: () => { captureEvents.push('chunk'); },
            finish: () => { captureEvents.push('finish'); },
            cancel: () => { captureEvents.push('cancel'); },
            fail: () => { captureEvents.push('fail'); },
          }),
        },
      }),
      onResponse: async (res, host) => {
        expect(typeof res['outbound.dialStartedAt']).toBe('number');
        expect(res['outbound.http.response'].ok).toBe(true);
        if (!res['outbound.http.response'].ok) return;

        expect(res['outbound.http.response'].value.head.status).toBe(201);
        expect(getHeader(res['outbound.http.response'].value.head.headers, 'content-type')).toBe('application/json');
        expect(getHeaders(res['outbound.http.response'].value.head.headers, 'set-cookie')).toEqual(['a=1', 'b=2']);

        const rawBody = res['outbound.http.response'].value.body;
        expect(rawBody).not.toBeNull();
        if (rawBody === null) return;
        expect(isStream(rawBody)).toBe(true);
        const chunks: Uint8Array[] = [];
        for await (const item of host.open(rawBody)) {
          expect(item.ok).toBe(true);
          if (item.ok) chunks.push(item.value);
        }
        readText = chunks.map(chunk => textDecoder.decode(chunk)).join('');
      },
    });

    expect(seenUrl).toBe('https://api.example.test/v1/echo');
    expect(seenMethod).toBe('POST');
    expect(seenBody).toBe('{"ping":true}');
    expect(readText).toBe('{"pong":true}');
    expect(captureEvents).toEqual(['response:201', 'chunk', 'finish']);
    expect(run.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('cancels unopened raw body stream on call cancel and on abnormal outer-stage exit without pulling a byte', async () => {
    let discardPulls = 0;
    let discardCancelled = false;
    const discardCaptureEvents: string[] = [];

    const discardRun = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/unopened',
        'outbound.http.method': 'GET',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                discardPulls += 1;
              },
              cancel() {
                discardCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { discardCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { discardCaptureEvents.push('chunk'); },
            finish: () => { discardCaptureEvents.push('finish'); },
            cancel: () => { discardCaptureEvents.push('cancel'); },
            fail: () => { discardCaptureEvents.push('fail'); },
          }),
        },
      }),
      onResponse: (res, _host, cancel) => {
        expect(res['outbound.http.response'].ok).toBe(true);
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        cancel();
      },
    });

    expect(discardPulls).toBe(0);
    expect(discardCancelled).toBe(true);
    expect(discardCaptureEvents).toEqual(['response:200', 'cancel']);
    expect(discardRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    // Outer stage throws after awaiting scope.next() without ever opening raw.value.body.
    let throwPulls = 0;
    let throwCancelled = false;
    const throwCaptureEvents: string[] = [];
    const outerBoom = new Error('outer stage failed before opening raw body');

    const failAfterSendStage = defineStep({
      name: 'test:fail-after-send',
      response: {
        needs: { 'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>() },
      },
      execute: async (req, scope) => {
        await scope.next(req);
        throw outerBoom;
      },
    });
    const throwingPipeline = compose({
      name: 'test:outer-throws-before-open',
      spaces: [upstreamSpace],
      request: SEND_HTTP_REQUEST_SPEC,
      response: SEND_HTTP_RESPONSE_SPEC,
      stages: [
        failAfterSendStage,
        sendHttpStage,
      ],
    });

    await expect(runPipeline(
      throwingPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/unopened-throw',
        'outbound.http.method': 'GET',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                throwPulls += 1;
              },
              cancel() {
                throwCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { throwCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { throwCaptureEvents.push('chunk'); },
            finish: () => { throwCaptureEvents.push('finish'); },
            cancel: () => { throwCaptureEvents.push('cancel'); },
            fail: () => { throwCaptureEvents.push('fail'); },
          }),
        },
      }),
    )).rejects.toBe(outerBoom);

    expect(throwPulls).toBe(0);
    expect(throwCancelled).toBe(true);
    expect(throwCaptureEvents).toEqual(['response:200', 'cancel']);
  });

  test('finishes capture immediately on null response body and surfaces byte-stream abort and transport errors', async () => {
    const nullCaptureEvents: string[] = [];
    const nullRun = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/empty',
        'outbound.http.method': 'GET',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, { status: 204 }),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { nullCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { nullCaptureEvents.push('chunk'); },
            finish: () => { nullCaptureEvents.push('finish'); },
            cancel: () => { nullCaptureEvents.push('cancel'); },
            fail: () => { nullCaptureEvents.push('fail'); },
          }),
        },
      }),
    });
    expect(nullRun.response['outbound.http.response'].ok).toBe(true);
    if (nullRun.response['outbound.http.response'].ok) {
      expect(nullRun.response['outbound.http.response'].value.body).toBeNull();
    }
    expect(nullCaptureEvents).toEqual(['response:204', 'finish']);

    const abortController = new AbortController();
    const abortReason = new Error('client disconnected mid-stream');
    let readerCancelled = false;
    const abortCaptureEvents: string[] = [];
    const abortItems: Result<Uint8Array, HttpTransportFailure>[] = [];

    await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/body-abort',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('partial'));
                    queueMicrotask(() => abortController.abort(abortReason));
                  }
                },
                cancel() {
                  readerCancelled = true;
                },
              }, { highWaterMark: 0 }),
              { status: 200 },
            );
          },
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { abortCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { abortCaptureEvents.push('chunk'); },
            finish: () => { abortCaptureEvents.push('finish'); },
            cancel: reason => { abortCaptureEvents.push(`cancel:${reason instanceof Error ? reason.message : String(reason)}`); },
            fail: () => { abortCaptureEvents.push('fail'); },
          }),
        },
      }),
      signal: abortController.signal,
      onResponse: async (res, host) => {
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const item of host.open(res['outbound.http.response'].value.body)) {
          abortItems.push(item);
        }
      },
    });

    expect(readerCancelled).toBe(true);
    expect(abortItems).toHaveLength(2);
    expect(abortItems[0]?.ok).toBe(true);
    expect(abortItems[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: abortReason } });
    expect(abortCaptureEvents).toEqual(['response:200', 'chunk', 'cancel:client disconnected mid-stream']);

    const errCaptureEvents: string[] = [];
    const errItems: Result<Uint8Array, HttpTransportFailure>[] = [];
    await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/body-err',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.error('raw-string-error');
              },
            }),
            { status: 200 },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { errCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { errCaptureEvents.push('chunk'); },
            finish: () => { errCaptureEvents.push('finish'); },
            cancel: () => { errCaptureEvents.push('cancel'); },
            fail: error => { errCaptureEvents.push(`fail:${error instanceof Error ? error.message : String(error)}`); },
          }),
        },
      }),
      onResponse: async (res, host) => {
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const item of host.open(res['outbound.http.response'].value.body)) {
          errItems.push(item);
        }
      },
    });

    expect(errItems).toHaveLength(1);
    expect(errItems[0]?.ok).toBe(false);
    if (errItems[0] && !errItems[0].ok && errItems[0].error.kind === 'transport') {
      expect(errItems[0].error.error).toBeInstanceOf(HttpTransportError);
      expect(errItems[0].error.error.message).toBe('raw-string-error');
    }
    expect(errCaptureEvents).toEqual(['response:200', 'fail:raw-string-error']);

    // A stray AbortError from the response stream while signal.aborted is false maps to transport, not aborted.
    const strayAbortErr = new DOMException('stream timeout', 'AbortError');
    const strayAbortCaptureEvents: string[] = [];
    const strayAbortItems: Result<Uint8Array, HttpTransportFailure>[] = [];
    await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/body-stray-abort',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.error(strayAbortErr);
              },
            }),
            { status: 200 },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { strayAbortCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { strayAbortCaptureEvents.push('chunk'); },
            finish: () => { strayAbortCaptureEvents.push('finish'); },
            cancel: () => { strayAbortCaptureEvents.push('cancel'); },
            fail: error => { strayAbortCaptureEvents.push(`fail:${error instanceof Error ? error.message : String(error)}`); },
          }),
        },
      }),
      onResponse: async (res, host) => {
        if (!res['outbound.http.response'].ok || res['outbound.http.response'].value.body === null) return;
        for await (const item of host.open(res['outbound.http.response'].value.body)) {
          strayAbortItems.push(item);
        }
      },
    });

    expect(strayAbortItems).toEqual([{ ok: false, error: { kind: 'transport', error: strayAbortErr } }]);
    expect(strayAbortCaptureEvents).toEqual(['response:200', 'fail:stream timeout']);
  });

  test('returns E1 transport err with dialStartedAt on post-dial failover errors and rethrows non-failover errors', async () => {
    const failoverError = new HttpTransportError(new Error('ECONNREFUSED'));
    const failoverRun = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/failover',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw failoverError; },
        },
      }),
    });

    expect(typeof failoverRun.response['outbound.dialStartedAt']).toBe('number');
    expect(failoverRun.response['outbound.http.response']).toEqual({
      ok: false,
      error: { kind: 'transport', error: failoverError },
    });
    if (!failoverRun.response['outbound.http.response'].ok && failoverRun.response['outbound.http.response'].error.kind === 'transport') {
      expect(failoverRun.response['outbound.http.response'].error.error).toBe(failoverError);
    }

    const configError = new NonFailoverConfigError('invalid proxy key');
    await expect(runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/config-error',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw configError; },
        },
      }),
    })).rejects.toBe(configError);
  });

  test('returns E1 aborted err without dialStartedAt on pre-dial abort and with dialStartedAt on mid-dial abort', async () => {
    const preController = new AbortController();
    const preReason = new Error('caller cancelled before dial');
    preController.abort(preReason);
    let fetcherCalled = false;

    const preRun = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/pre-abort',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            fetcherCalled = true;
            return new Response('never');
          },
        },
      }),
      signal: preController.signal,
    });

    expect(fetcherCalled).toBe(false);
    expect('outbound.dialStartedAt' in preRun.response).toBe(false);
    expect(preRun.response['outbound.http.response']).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: preReason },
    });

    const midController = new AbortController();
    const midReason = new DOMException('cancelled during dial', 'AbortError');
    const midCaptureEvents: string[] = [];

    const midRun = await runTerminalStage({
      space: upstreamSpace,
      stage: sendHttpStage,
      requestSpec: SEND_HTTP_REQUEST_SPEC,
      responseSpec: SEND_HTTP_RESPONSE_SPEC,
      request: {
        upstream: stubUpstreamSnapshot(),
        'outbound.http.url': 'https://api.example.test/v1/mid-abort',
        'outbound.http.method': 'POST',
        'outbound.http.headers': [],
        'outbound.http.body': { kind: 'none' },
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            midController.abort(midReason);
            throw midReason;
          },
          capture: (): HttpCaptureRecorder => ({
            recordResponse: () => { midCaptureEvents.push('response'); },
            recordChunk: () => { midCaptureEvents.push('chunk'); },
            finish: () => { midCaptureEvents.push('finish'); },
            cancel: reason => { midCaptureEvents.push(`cancel:${reason instanceof Error ? reason.message : String(reason)}`); },
            fail: () => { midCaptureEvents.push('fail'); },
          }),
        },
      }),
      signal: midController.signal,
    });

    expect(typeof midRun.response['outbound.dialStartedAt']).toBe('number');
    expect(midRun.response['outbound.http.response']).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: midReason },
    });
    expect(midCaptureEvents).toEqual(['cancel:cancelled during dial']);
  });

  test('toUpstreamSnapshot projects only data-plane fields including version', () => {
    const snapshot = toUpstreamSnapshot({
      id: 'up-42',
      kind: 'vertex',
      name: 'Vertex',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      config: { project: 'p1' },
      state: { cached: true },
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [{ id: 'direct_fetch' }],
      modelPrefix: null,
      hue: 180,
      version: 7,
    });
    expect(snapshot).toEqual({
      id: 'up-42',
      kind: 'vertex',
      version: 7,
      config: { project: 'p1' },
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });
  });
});
