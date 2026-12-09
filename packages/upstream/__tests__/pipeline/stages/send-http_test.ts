import { describe, expect, test } from 'vitest';

import { readResponseBytes } from '../../../src/http/body.ts';
import type { HttpCaptureRecorder } from '../../../src/http/types.ts';
import { toUpstreamSnapshot, upstreamBaseSpace } from '../../../src/pipeline/space.ts';
import { createSendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  runTerminalStage,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError } from '@floway-dev/http';
import { getHeader, getHeaders, optional, required } from '@floway-dev/pipeline';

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
  'outbound.http.raw': required,
  'outbound.http.dialStartedAt': optional,
} as const;

describe('createSendHttpStage', () => {
  test('dials outbound.http.* request into outbound.http.raw + dialStartedAt and hands off claimed body without double-cancelling', async () => {
    const defaultStage = createSendHttpStage();
    expect(defaultStage.name).toBe('upstream:send-http');

    const namedStage = createSendHttpStage({ name: 'custom:send-http' });
    expect(namedStage.name).toBe('custom:send-http');

    const captureEvents: string[] = [];
    let seenUrl = '';
    let seenMethod = '';
    let seenBody = '';
    let readText = '';

    const run = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: namedStage,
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
        expect(typeof res['outbound.http.dialStartedAt']).toBe('number');
        expect(res['outbound.http.raw'].ok).toBe(true);
        if (!res['outbound.http.raw'].ok) return;

        expect(res['outbound.http.raw'].value.head.status).toBe(201);
        expect(getHeader(res['outbound.http.raw'].value.head.headers, 'content-type')).toBe('application/json');
        expect(getHeaders(res['outbound.http.raw'].value.head.headers, 'set-cookie')).toEqual(['a=1', 'b=2']);

        const claimed = host.open(res['outbound.http.raw'].value.body);
        const read = await readResponseBytes(claimed.body, host.signal, claimed.recorder);
        expect(read.ok).toBe(true);
        if (read.ok) {
          readText = textDecoder.decode(read.value);
        }
      },
    });

    expect(seenUrl).toBe('https://api.example.test/v1/echo');
    expect(seenMethod).toBe('POST');
    expect(seenBody).toBe('{"ping":true}');
    expect(readText).toBe('{"pong":true}');
    expect(captureEvents).toEqual(['response:201', 'chunk', 'finish']);
    expect(run.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('auto-disposes unopened raw body resource on host discard and on abnormal outer-stage exit without pulling a byte', async () => {
    let discardPulls = 0;
    let discardCancelled = false;
    const discardCaptureEvents: string[] = [];

    const discardRun = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: createSendHttpStage(),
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
      onResponse: (res, host) => {
        expect(res['outbound.http.raw'].ok).toBe(true);
        if (!res['outbound.http.raw'].ok) return;
        host.discard(res['outbound.http.raw'].value.body);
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

    const throwingPipeline = upstreamBaseSpace.compose('test:outer-throws-before-open', {
      request: SEND_HTTP_REQUEST_SPEC,
      response: SEND_HTTP_RESPONSE_SPEC,
      stages: [
        upstreamBaseSpace.stage.step({
          name: 'test:fail-after-send',
          response: {
            needs: { 'outbound.http.raw': required },
          },
          execute: async (req, scope) => {
            await scope.next(req);
            throw outerBoom;
          },
        }),
        createSendHttpStage(),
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

  test('returns E1 transport err with dialStartedAt on failover errors and rethrows non-failover errors', async () => {
    const failoverError = new HttpTransportError(new Error('ECONNREFUSED'));
    const failoverRun = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: createSendHttpStage(),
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

    expect(typeof failoverRun.response['outbound.http.dialStartedAt']).toBe('number');
    expect(failoverRun.response['outbound.http.raw']).toEqual({
      ok: false,
      error: { kind: 'transport', error: failoverError },
    });
    if (!failoverRun.response['outbound.http.raw'].ok && failoverRun.response['outbound.http.raw'].error.kind === 'transport') {
      expect(failoverRun.response['outbound.http.raw'].error.error).toBe(failoverError);
    }

    const configError = new NonFailoverConfigError('invalid proxy key');
    await expect(runTerminalStage({
      space: upstreamBaseSpace,
      stage: createSendHttpStage(),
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
      space: upstreamBaseSpace,
      stage: createSendHttpStage(),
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
    expect('outbound.http.dialStartedAt' in preRun.response).toBe(false);
    expect(preRun.response['outbound.http.raw']).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: preReason },
    });

    const midController = new AbortController();
    const midReason = new DOMException('cancelled during dial', 'AbortError');
    const midCaptureEvents: string[] = [];

    const midRun = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: createSendHttpStage(),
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

    expect(typeof midRun.response['outbound.http.dialStartedAt']).toBe('number');
    expect(midRun.response['outbound.http.raw']).toEqual({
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
      flagOverrides: {},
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
