import { describe, expect, test } from 'vitest';

import type { HttpResponseHead } from '../../../src/pipeline/http.ts';
import { upstreamBaseSpace } from '../../../src/pipeline/space.ts';
import { httpTerminal } from '../../../src/pipeline/stages/http-terminal.ts';
import { getHeaders, required, secret } from '@floway-dev/pipeline';
import {
  runTerminalStageContract,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe('httpTerminal', () => {
  test('unwraps Secret headers on the wire, preserves multi-value request and Set-Cookie response headers, and streams body bytes', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: unknown;
    let capturedBody: Uint8Array | null = null;
    let capturedFlag: boolean | undefined;

    const services = stubUpstreamServices({
      fetcher: (_upstream, options) => async (url, init) => {
        capturedFlag = options?.capture;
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
    });

    const receivedChunks: Uint8Array[] = [];
    let receivedHead: HttpResponseHead | null = null;

    const { background } = await runTerminalStageContract({
      space: upstreamBaseSpace,
      stage: httpTerminal,
      requestSpec: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
        upstream: required,
      },
      responseSpec: {
        'http.result': required,
      },
      request: {
        'http.url': 'https://api.example.test/v1/test',
        'http.method': 'POST',
        'http.headers': [
          ['authorization', secret('Bearer super-secret-token')],
          ['x-multi', 'first'],
          ['x-multi', 'second'],
        ],
        'http.body': textEncoder.encode('payload-bytes'),
        upstream: stubUpstreamSnapshot(),
      },
      services,
      onAnswer: async (answer, host) => {
        expect(answer['http.result'].ok).toBe(true);
        if (!answer['http.result'].ok) return;
        receivedHead = answer['http.result'].value.head;
        const body = answer['http.result'].value.body;
        expect(body).not.toBeNull();
        if (body === null) return;
        for await (const item of host.open(body)) {
          expect(item.ok).toBe(true);
          if (item.ok) receivedChunks.push(item.value);
        }
      },
    });

    expect(capturedFlag).toBe(true);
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
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });
});
