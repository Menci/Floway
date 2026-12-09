import { describe, expect, test } from 'vitest';

import type { HttpCaptureRequest, HttpResponseHead } from '../../../src/http/types.ts';
import { upstreamBaseSpace } from '../../../src/pipeline/space.ts';
import { sendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runTerminalStage,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { getHeaders, isSecret, optional, required, secret } from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe('sendHttpStage', () => {
  test('unwraps Secret headers on the wire, records http.dialStartedAt, and streams body bytes through http.capture', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: unknown;
    let capturedBody: Uint8Array | null = null;
    const captureLog: string[] = [];
    let captureRequest: HttpCaptureRequest | null = null;
    const captureChunks: Uint8Array[] = [];

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async (url, init) => {
          capturedUrl = url;
          capturedMethod = init.method ?? '';
          capturedHeaders = init.headers;
          capturedBody = init.body === undefined || init.body === null
            ? null
            : new Uint8Array(await new Response(init.body).arrayBuffer());

          const headers = new Headers();
          headers.set('content-type', 'application/json');
          headers.append('set-cookie', 'a=1; Path=/');
          headers.append('set-cookie', 'b=2; Path=/');
          return new Response(textEncoder.encode('{"ok":true}'), {
            status: 201,
            statusText: 'Created',
            headers,
          });
        },
        capture: request => {
          captureRequest = request;
          captureLog.push('start');
          return {
            recordResponse: head => { captureLog.push(`response:${head.status}`); },
            recordChunk: chunk => { captureChunks.push(chunk.slice()); captureLog.push('chunk'); },
            finish: () => { captureLog.push('finish'); },
            cancel: () => { captureLog.push('cancel'); },
            fail: () => { captureLog.push('fail'); },
          };
        },
      },
    });

    const receivedChunks: Uint8Array[] = [];
    let receivedHead: HttpResponseHead | null = null;

    const { response, background } = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: sendHttpStage,
      requestSpec: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
        upstream: required,
      },
      responseSpec: {
        'http.raw': required,
        'http.dialStartedAt': optional,
      },
      request: {
        'http.url': 'https://api.example.test/v1/test',
        'http.method': 'POST',
        'http.headers': [
          ['authorization', secret('Bearer super-secret-token')],
          ['x-multi', 'first'],
          ['x-multi', 'second'],
        ],
        'http.body': { kind: 'text', text: 'payload-bytes' },
        upstream: stubUpstreamSnapshot({ id: 'up-capture' }),
      },
      services,
      onResponse: async (res, host) => {
        expect(res['http.raw'].ok).toBe(true);
        if (!res['http.raw'].ok) return;
        receivedHead = res['http.raw'].value.head;
        const body = res['http.raw'].value.body;
        expect(body).not.toBeNull();
        if (body === null) return;
        for await (const item of host.open(body)) {
          expect(item.ok).toBe(true);
          if (item.ok) receivedChunks.push(item.value);
        }
      },
    });

    expect(typeof response['http.dialStartedAt']).toBe('number');
    expect(capturedUrl).toBe('https://api.example.test/v1/test');
    expect(capturedMethod).toBe('POST');
    expect(capturedHeaders).toEqual([
      ['authorization', 'Bearer super-secret-token'],
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(capturedBody).toEqual(textEncoder.encode('payload-bytes'));
    expect(receivedHead).not.toBeNull();
    expect(receivedHead!.status).toBe(201);
    expect(getHeaders(receivedHead!.headers, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect(textDecoder.decode(receivedChunks[0]!)).toBe('{"ok":true}');
    expect(captureRequest).not.toBeNull();
    expect(captureRequest!.upstreamId).toBe('up-capture');
    expect(captureRequest!.headers[0]?.[0]).toBe('authorization');
    expect(isSecret(captureRequest!.headers[0]?.[1])).toBe(true);
    expect(String(captureRequest!.headers[0]?.[1])).toBe('[REDACTED]');
    expect(captureRequest!.headers.slice(1)).toEqual([
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(captureRequest!.body).toEqual(textEncoder.encode('payload-bytes'));
    expect(textDecoder.decode(captureChunks[0]!)).toBe('{"ok":true}');
    expect(captureLog).toEqual(['start', 'response:201', 'chunk', 'finish']);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('notifies http.capture.fail on fetch rejection and omits http.dialStartedAt when aborted before dial', async () => {
    const events: string[] = [];
    const failed = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: sendHttpStage,
      requestSpec: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
        upstream: required,
      },
      responseSpec: {
        'http.raw': required,
        'http.dialStartedAt': optional,
      },
      request: {
        'http.url': 'https://api.example.test/v1/fail',
        'http.method': 'POST',
        'http.headers': [],
        'http.body': { kind: 'none' },
        upstream: stubUpstreamSnapshot(),
      },
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw new Error('ECONNRESET'); },
          capture: () => ({
            recordResponse: () => { events.push('response'); },
            recordChunk: () => { events.push('chunk'); },
            finish: () => { events.push('finish'); },
            cancel: () => { events.push('cancel'); },
            fail: err => { events.push(`fail:${err instanceof Error ? err.message : String(err)}`); },
          }),
        },
      }),
    });
    expect(failed.response['http.raw'].ok).toBe(false);
    expect(typeof failed.response['http.dialStartedAt']).toBe('number');
    expect(events).toEqual(['fail:ECONNRESET']);

    const controller = new AbortController();
    controller.abort(new Error('already-aborted'));
    let captureInvoked = false;
    const preAborted = await runTerminalStage({
      space: upstreamBaseSpace,
      stage: sendHttpStage,
      requestSpec: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
        upstream: required,
      },
      responseSpec: {
        'http.raw': required,
        'http.dialStartedAt': optional,
      },
      request: {
        'http.url': 'https://api.example.test/v1/aborted',
        'http.method': 'POST',
        'http.headers': [],
        'http.body': { kind: 'none' },
        upstream: stubUpstreamSnapshot(),
      },
      signal: controller.signal,
      services: stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw new Error('must not dial'); },
          capture: () => {
            captureInvoked = true;
            return {
              recordResponse: () => {},
              recordChunk: () => {},
              finish: () => {},
              cancel: () => {},
              fail: () => {},
            };
          },
        },
      }),
    });
    expect(preAborted.response['http.raw'].ok).toBe(false);
    expect(preAborted.response['http.dialStartedAt']).toBeUndefined();
    expect(captureInvoked).toBe(false);
  });
});
