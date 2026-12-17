import { describe, expect, test } from 'vitest';

import type { HttpCaptureRecorder, HttpTransportFailure } from '../../../src/http/types.ts';
import { upstreamSpace } from '../../../src/pipeline/space.ts';
import { readHttpResponseStage } from '../../../src/pipeline/stages/read-http-response.ts';
import { sendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HttpTransportError } from '@floway-dev/http';
import { isRawNumber } from '@floway-dev/json-shared';
import { compose, getHeader, isStream, optional, required, type Result } from '@floway-dev/pipeline';
import { type SseReadableFrame } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

const buildReadHttpPipeline = () =>
  compose({
    name: 'test:read-http-response',
    spaces: [upstreamSpace],
    request: {
      upstream: required,
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
    response: {
      'outbound.http.framed': required,
      'outbound.http.dialStartedAt': optional,
    },
    stages: [
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const baseRequest = () => ({
  upstream: stubUpstreamSnapshot(),
  'outbound.http.url': 'https://api.example.test/v1/resource',
  'outbound.http.method': 'POST',
  'outbound.http.headers': [] as const,
  'outbound.http.body': { kind: 'none' } as const,
});

describe('readHttpResponseStage', () => {
  test('passes through E1 transport and pre-dial abort failures on outbound.http.framed with outbound.http.raw consumed', async () => {
    expect(readHttpResponseStage.name).toBe('upstream:read-http-response');

    const pipeline = buildReadHttpPipeline();
    const transportError = new HttpTransportError(new Error('ECONNRESET'));

    const transportRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw transportError; },
        },
      }),
    );

    expect(typeof transportRun.response['outbound.http.dialStartedAt']).toBe('number');
    expect(transportRun.response['outbound.http.framed']).toEqual({
      ok: false,
      error: { kind: 'transport', error: transportError },
    });
    expect('outbound.http.raw' in transportRun.response).toBe(false);

    const abortController = new AbortController();
    const abortReason = new Error('pre-dial cancel');
    abortController.abort(abortReason);

    const abortRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('never'),
        },
      }),
      { signal: abortController.signal },
    );

    expect('outbound.http.dialStartedAt' in abortRun.response).toBe(false);
    expect('outbound.http.raw' in abortRun.response).toBe(false);
    expect(abortRun.response['outbound.http.framed']).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: abortReason },
    });
  });

  test('streams 2xx text/event-stream into framed ok sse body and returns none for bodyless 2xx SSE', async () => {
    const pipeline = buildReadHttpPipeline();
    const captureEvents: string[] = [];
    const frames: Result<SseReadableFrame, HttpTransportFailure>[] = [];

    const streamRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'event: delta\ndata: {"n":1}\n\n{"bare":true}\n\ndata: trailing-no-blank',
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { captureEvents.push(`response:${head.status}`); },
            recordChunk: () => { captureEvents.push('chunk'); },
            finish: () => { captureEvents.push('finish'); },
            cancel: () => { captureEvents.push('cancel'); },
            fail: () => { captureEvents.push('fail'); },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res['outbound.http.framed'].ok).toBe(true);
          if (!res['outbound.http.framed'].ok) return;
          expect(res['outbound.http.framed'].value.kind).toBe('ok');
          if (res['outbound.http.framed'].value.kind !== 'ok') return;
          expect(res['outbound.http.framed'].value.head.status).toBe(200);
          expect(res['outbound.http.framed'].value.body.kind).toBe('sse');
          if (res['outbound.http.framed'].value.body.kind !== 'sse') return;
          expect(isStream(res['outbound.http.framed'].value.body.stream)).toBe(true);
          for await (const frame of host.open(res['outbound.http.framed'].value.body.stream)) {
            frames.push(frame);
          }
        },
      },
    );

    expect(frames).toEqual([
      { ok: true, value: { type: 'sse', event: 'delta', data: '{"n":1}' } },
      { ok: true, value: { type: 'sse-raw', data: '{"bare":true}' } },
      { ok: true, value: { type: 'sse', data: 'trailing-no-blank' } },
    ]);
    expect(captureEvents).toEqual(['response:200', 'chunk', 'finish']);
    expect(streamRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    // Bodyless 2xx SSE -> ok({ kind: 'ok', head, body: { kind: 'none' } }) and finishes capture.
    const emptyCaptureEvents: string[] = [];
    const emptyRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { emptyCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { emptyCaptureEvents.push('chunk'); },
            finish: () => { emptyCaptureEvents.push('finish'); },
            cancel: () => { emptyCaptureEvents.push('cancel'); },
            fail: () => { emptyCaptureEvents.push('fail'); },
          }),
        },
      }),
    );

    expect(emptyRun.response['outbound.http.framed'].ok).toBe(true);
    if (emptyRun.response['outbound.http.framed'].ok) {
      expect(emptyRun.response['outbound.http.framed'].value.kind).toBe('ok');
      if (emptyRun.response['outbound.http.framed'].value.kind === 'ok') {
        expect(emptyRun.response['outbound.http.framed'].value.head.status).toBe(200);
        expect(emptyRun.response['outbound.http.framed'].value.body).toEqual({ kind: 'none' });
      }
    }
    expect(emptyCaptureEvents).toEqual(['response:200', 'finish']);
  });

  test('cancels unopened 2xx SSE stream on call cancel without pulling a byte and interrupts mid-stream read on call cancel', async () => {
    const pipeline = buildReadHttpPipeline();
    let unopenedPulls = 0;
    let unopenedCancelled = false;
    const unopenedCaptureEvents: string[] = [];

    const unopenedRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                unopenedPulls += 1;
              },
              cancel() {
                unopenedCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { unopenedCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { unopenedCaptureEvents.push('chunk'); },
            finish: () => { unopenedCaptureEvents.push('finish'); },
            cancel: () => { unopenedCaptureEvents.push('cancel'); },
            fail: () => { unopenedCaptureEvents.push('fail'); },
          }),
        },
      }),
      {
        onResponse: (res, _host, cancel) => {
          expect(res['outbound.http.framed'].ok).toBe(true);
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          cancel();
        },
      },
    );

    expect(unopenedPulls).toBe(0);
    expect(unopenedCancelled).toBe(true);
    expect(unopenedCaptureEvents).toEqual(['response:200', 'cancel']);
    expect(unopenedRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    // Mid-stream call cancellation aborts the underlying reader and interrupts the pending pull.
    let midPulls = 0;
    let midCancelled = false;
    const midCaptureEvents: string[] = [];

    const midRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull(ctrl) {
                midPulls += 1;
                if (midPulls === 1) {
                  ctrl.enqueue(textEncoder.encode('data: first\n\n'));
                }
              },
              cancel() {
                midCancelled = true;
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { midCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { midCaptureEvents.push('chunk'); },
            finish: () => { midCaptureEvents.push('finish'); },
            cancel: () => { midCaptureEvents.push('cancel'); },
            fail: () => { midCaptureEvents.push('fail'); },
          }),
        },
      }),
      {
        onResponse: async (res, host, cancel) => {
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          const reader = host.open(res['outbound.http.framed'].value.body.stream);
          const first = await reader.next();
          expect(first).toEqual({ done: false, value: { ok: true, value: { type: 'sse', data: 'first' } } });

          const pending = reader.next();
          await Promise.resolve();
          cancel();

          const interrupted = await pending;
          expect(interrupted.done).toBe(false);
          if (!interrupted.done) {
            expect(interrupted.value.ok).toBe(false);
            if (!interrupted.value.ok) {
              expect(interrupted.value.error.kind).toBe('aborted');
            }
          }
          await expect(reader.next()).rejects.toThrow('Cannot read from StreamReader: custody has ended');
        },
      },
    );

    expect(midCancelled).toBe(true);
    expect(midCaptureEvents).toEqual(['response:200', 'chunk', 'cancel']);
    expect(midRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('emits E3 aborted and transport failures on 2xx SSE streams', async () => {
    const pipeline = buildReadHttpPipeline();

    // 1. Mid-stream caller abort -> yields { ok: false, error: { kind: 'aborted', reason } }
    const abortController = new AbortController();
    const abortReason = new Error('client hung up');
    const abortCaptureEvents: string[] = [];
    const abortFrames: Result<SseReadableFrame, HttpTransportFailure>[] = [];

    await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('data: part-1\n\n'));
                  } else {
                    queueMicrotask(() => abortController.abort(abortReason));
                  }
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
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
      {
        signal: abortController.signal,
        onResponse: async (res, host) => {
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          for await (const frame of host.open(res['outbound.http.framed'].value.body.stream)) {
            abortFrames.push(frame);
          }
        },
      },
    );

    expect(abortFrames).toEqual([
      { ok: true, value: { type: 'sse', data: 'part-1' } },
      { ok: false, error: { kind: 'aborted', reason: abortReason } },
    ]);
    expect(abortCaptureEvents).toEqual(['response:200', 'chunk', 'cancel:client hung up']);

    // 2. Abort after 200 headers arrived but before stream is opened.
    const preOpenController = new AbortController();
    const preOpenReason = new Error('aborted before stream open');
    let preOpenCancelled = false;
    const preOpenFrames: Result<SseReadableFrame, HttpTransportFailure>[] = [];

    await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                preOpenCancelled = true;
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        signal: preOpenController.signal,
        onResponse: async (res, host) => {
          preOpenController.abort(preOpenReason);
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          for await (const frame of host.open(res['outbound.http.framed'].value.body.stream)) {
            preOpenFrames.push(frame);
          }
        },
      },
    );

    expect(preOpenCancelled).toBe(true);
    expect(preOpenFrames).toEqual([
      { ok: false, error: { kind: 'aborted', reason: preOpenReason } },
    ]);

    // 3. Mid-stream transport failure (Error and non-Error).
    const socketError = new Error('socket reset mid-sse');
    const errCaptureEvents: string[] = [];
    const errFrames: Result<SseReadableFrame, HttpTransportFailure>[] = [];

    await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('data: ok\n\n'));
                    return;
                  }
                  ctrl.error(socketError);
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { errCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { errCaptureEvents.push('chunk'); },
            finish: () => { errCaptureEvents.push('finish'); },
            cancel: () => { errCaptureEvents.push('cancel'); },
            fail: error => { errCaptureEvents.push(`fail:${error instanceof Error ? error.message : String(error)}`); },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          for await (const frame of host.open(res['outbound.http.framed'].value.body.stream)) {
            errFrames.push(frame);
          }
        },
      },
    );

    expect(errFrames).toEqual([
      { ok: true, value: { type: 'sse', data: 'ok' } },
      { ok: false, error: { kind: 'transport', error: socketError } },
    ]);
    expect(errCaptureEvents).toEqual(['response:200', 'chunk', 'fail:socket reset mid-sse']);

    const nonErrorFrames: Result<SseReadableFrame, HttpTransportFailure>[] = [];
    await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.error('string-socket-failure');
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res['outbound.http.framed'].ok || res['outbound.http.framed'].value.kind !== 'ok' || res['outbound.http.framed'].value.body.kind !== 'sse') return;
          for await (const frame of host.open(res['outbound.http.framed'].value.body.stream)) {
            nonErrorFrames.push(frame);
          }
        },
      },
    );
    expect(nonErrorFrames).toHaveLength(1);
    expect(nonErrorFrames[0]?.ok).toBe(false);
    if (nonErrorFrames[0] && !nonErrorFrames[0].ok && nonErrorFrames[0].error.kind === 'transport') {
      expect(nonErrorFrames[0].error.error).toBeInstanceOf(HttpTransportError);
      expect(nonErrorFrames[0].error.error.message).toBe('string-socket-failure');
    }
  });

  test('frames 2xx buffered bodies as ok and non-2xx bodies (including text/event-stream and empty body) as error-body', async () => {
    const pipeline = buildReadHttpPipeline();

    // JSON preserving raw numbers.
    const rawJson = '{"id":9007199254740993,"prob":1.0,"ok":true}';
    const jsonRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(rawJson, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(jsonRun.response['outbound.http.framed'].ok).toBe(true);
    if (jsonRun.response['outbound.http.framed'].ok) {
      expect(jsonRun.response['outbound.http.framed'].value.kind).toBe('ok');
      if (jsonRun.response['outbound.http.framed'].value.kind === 'ok') {
        expect(jsonRun.response['outbound.http.framed'].value.head.status).toBe(200);
        expect(jsonRun.response['outbound.http.framed'].value.body.kind).toBe('json');
        if (jsonRun.response['outbound.http.framed'].value.body.kind === 'json') {
          const value = jsonRun.response['outbound.http.framed'].value.body.value as Record<string, unknown>;
          expect(isRawNumber(value.id)).toBe(true);
          expect(isRawNumber(value.prob)).toBe(true);
          expect(JSON.stringify(value)).toBe(rawJson);
        }
      }
    }

    // Plain text.
    const textRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('plain body', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        },
      }),
    );
    expect(textRun.response['outbound.http.framed'].ok).toBe(true);
    if (textRun.response['outbound.http.framed'].ok) {
      expect(textRun.response['outbound.http.framed'].value.kind).toBe('ok');
      if (textRun.response['outbound.http.framed'].value.kind === 'ok') {
        expect(textRun.response['outbound.http.framed'].value.body).toEqual({ kind: 'text', text: 'plain body' });
      }
    }

    // Empty body (204).
    const noneRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, { status: 204 }),
        },
      }),
    );
    expect(noneRun.response['outbound.http.framed'].ok).toBe(true);
    if (noneRun.response['outbound.http.framed'].ok) {
      expect(noneRun.response['outbound.http.framed'].value.kind).toBe('ok');
      if (noneRun.response['outbound.http.framed'].value.kind === 'ok') {
        expect(noneRun.response['outbound.http.framed'].value.head.status).toBe(204);
        expect(noneRun.response['outbound.http.framed'].value.body).toEqual({ kind: 'none' });
      }
    }

    // Non-2xx response with text/event-stream content-type is buffered into error-body, never streamed.
    const errorSseRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('upstream overloaded', {
            status: 503,
            headers: { 'content-type': 'text/event-stream' },
          }),
        },
      }),
    );
    expect(errorSseRun.response['outbound.http.framed'].ok).toBe(true);
    if (errorSseRun.response['outbound.http.framed'].ok) {
      expect(errorSseRun.response['outbound.http.framed'].value.kind).toBe('error-body');
      if (errorSseRun.response['outbound.http.framed'].value.kind === 'error-body') {
        expect(errorSseRun.response['outbound.http.framed'].value.head.status).toBe(503);
        expect(errorSseRun.response['outbound.http.framed'].value.body).toEqual({
          kind: 'text',
          text: 'upstream overloaded',
        });
      }
    }

    // Non-2xx empty response (null body) frames into error-body with kind: 'none'.
    const errorEmptyRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, { status: 502 }),
        },
      }),
    );
    expect(errorEmptyRun.response['outbound.http.framed'].ok).toBe(true);
    if (errorEmptyRun.response['outbound.http.framed'].ok) {
      expect(errorEmptyRun.response['outbound.http.framed'].value.kind).toBe('error-body');
      if (errorEmptyRun.response['outbound.http.framed'].value.kind === 'error-body') {
        expect(errorEmptyRun.response['outbound.http.framed'].value.head.status).toBe(502);
        expect(errorEmptyRun.response['outbound.http.framed'].value.body).toEqual({ kind: 'none' });
      }
    }
  });

  test('returns E2 mid-body transport and abort failures as framed body-error while preserving response head', async () => {
    const pipeline = buildReadHttpPipeline();

    // Mid-body transport failure.
    const transportDrop = new Error('connection dropped mid-body');
    const dropCaptureEvents: string[] = [];
    const dropRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('{"partial":'));
                    return;
                  }
                  ctrl.error(transportDrop);
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json', 'x-req-id': 'drop-1' } },
            );
          },
          capture: (): HttpCaptureRecorder => ({
            recordResponse: head => { dropCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { dropCaptureEvents.push('chunk'); },
            finish: () => { dropCaptureEvents.push('finish'); },
            cancel: () => { dropCaptureEvents.push('cancel'); },
            fail: err => { dropCaptureEvents.push(`fail:${err instanceof Error ? err.message : String(err)}`); },
          }),
        },
      }),
    );

    expect(dropRun.response['outbound.http.framed'].ok).toBe(true);
    if (dropRun.response['outbound.http.framed'].ok) {
      expect(dropRun.response['outbound.http.framed'].value.kind).toBe('body-error');
      if (dropRun.response['outbound.http.framed'].value.kind === 'body-error') {
        expect(dropRun.response['outbound.http.framed'].value.head.status).toBe(200);
        expect(getHeader(dropRun.response['outbound.http.framed'].value.head.headers, 'x-req-id')).toBe('drop-1');
        expect(dropRun.response['outbound.http.framed'].value.error).toEqual({
          kind: 'transport',
          error: transportDrop,
        });
      }
    }
    expect(dropCaptureEvents).toEqual(['response:200', 'chunk', 'fail:connection dropped mid-body']);

    // Mid-body caller abort (returns value, never throws).
    const abortController = new AbortController();
    const abortReason = new Error('client disconnected mid-body');
    const abortCaptureEvents: string[] = [];
    const abortRun = await runPipeline(
      pipeline,
      baseRequest(),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('partial-'));
                  } else {
                    queueMicrotask(() => abortController.abort(abortReason));
                  }
                },
              }, { highWaterMark: 0 }),
              { status: 200, headers: { 'content-type': 'text/plain', 'x-req-id': 'abort-1' } },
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
      { signal: abortController.signal },
    );

    expect(abortRun.response['outbound.http.framed'].ok).toBe(true);
    if (abortRun.response['outbound.http.framed'].ok) {
      expect(abortRun.response['outbound.http.framed'].value.kind).toBe('body-error');
      if (abortRun.response['outbound.http.framed'].value.kind === 'body-error') {
        expect(abortRun.response['outbound.http.framed'].value.head.status).toBe(200);
        expect(getHeader(abortRun.response['outbound.http.framed'].value.head.headers, 'x-req-id')).toBe('abort-1');
        expect(abortRun.response['outbound.http.framed'].value.error).toEqual({
          kind: 'aborted',
          reason: abortReason,
        });
      }
    }
    expect(abortCaptureEvents).toEqual(['response:200', 'chunk', 'cancel:client disconnected mid-body']);
  });
});
