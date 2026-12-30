import { describe, expect, it } from 'vitest';

import {
  createEncodeProtocolResponseStage,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
  SSE_COMMENT_KEEP_ALIVE_FRAME,
} from '../../../../src/pipelines/common/index.ts';
import { wrapNonJsonApiError } from '../../../../src/pipelines/common/lib/openai-errors.ts';
import { createTestPipelineEnv } from '../test-fixtures.ts';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineTerminal,
  err,
  getHeader,
  isStream,
  ok,
  optional,
  required,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import { sseFrame } from '@floway-dev/protocols/common';
import {
  operationOk,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

describe('createEncodeProtocolResponseStage', () => {
  it('streams raw byte streams directly without keep-alive framing while filtering hop-by-hop headers and preserving content-type', async () => {
    const env = createTestPipelineEnv();
    const bytesOpSpace = defineSpace<
      Record<never, never>,
      { response: Result<OperationOk<Stream<Uint8Array, OperationStreamError>>, OperationError<unknown>> }
    >();

    const encodeStage = createEncodeProtocolResponseStage({
      name: 'test:bytes-stream:encode-protocol-response',
      wrapNonJson: wrapNonJsonApiError,
      stream: {
        kind: 'bytes',
        panicLogMessage: 'test bytes panic',
      },
    });

    const entry = compile(compose({
      name: 'test:bytes-stream',
      spaces: [gatewaySpace, bytesOpSpace],
      request: {},
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        encodeStage,
        defineTerminal({
          name: 'test:emit-bytes-stream',
          response: {
            response: required<Result<OperationOk<Stream<Uint8Array, OperationStreamError>>, OperationError<unknown>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<Uint8Array, OperationStreamError>>(scope, () => (async function* () {
              yield ok(new Uint8Array([0xff, 0xfb, 0x90]));
              yield ok(new Uint8Array([0x00, 0x01]));
            })());
            return {
              response: operationOk(
                {
                  status: 200,
                  headers: [
                    ['content-type', 'audio/mpeg'],
                    ['transfer-encoding', 'chunked'],
                    ['x-audio-id', 'aud-1'],
                  ],
                },
                stream,
              ),
            };
          },
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(entry, {}, env.services);
    const res = await call;
    const { head, body } = res['inbound.http.response'];

    expect(head.status).toBe(200);
    expect(getHeader(head.headers, 'content-type')).toBe('audio/mpeg');
    expect(getHeader(head.headers, 'x-audio-id')).toBe('aud-1');
    expect(getHeader(head.headers, 'transfer-encoding')).toBeUndefined();
    expect(body !== null && isStream(body)).toBe(true);
    if (body === null || !isStream(body)) throw new Error('expected stream');

    const chunks: number[][] = [];
    for await (const item of host.open(body)) {
      expect(item.ok).toBe(true);
      if (item.ok) chunks.push(Array.from(item.value));
    }
    host.cancel(call);
    host.close();

    expect(chunks).toEqual([[0xff, 0xfb, 0x90], [0x00, 0x01]]);

    // Mid-stream transport failure on a raw byte stream terminates cleanly without crashing the host.
    const failingEntry = compile(compose({
      name: 'test:bytes-stream-error',
      spaces: [gatewaySpace, bytesOpSpace],
      request: {},
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        encodeStage,
        defineTerminal({
          name: 'test:emit-failing-bytes-stream',
          response: {
            response: required<Result<OperationOk<Stream<Uint8Array, OperationStreamError>>, OperationError<unknown>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<Uint8Array, OperationStreamError>>(scope, () => (async function* () {
              yield ok(new Uint8Array([0x01]));
              yield err<OperationStreamError>({
                kind: 'transport',
                error: { kind: 'transport', error: new Error('upstream reset') },
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [['content-type', 'audio/mpeg']] }, stream),
            };
          },
        }),
      ],
    }));

    const errHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const errCall = errHost.run(failingEntry, {}, env.services);
    const errRes = await errCall;
    const errBody = errRes['inbound.http.response'].body;
    if (errBody === null || !isStream(errBody)) throw new Error('expected stream');
    const partialChunks: number[][] = [];
    for await (const item of errHost.open(errBody)) {
      expect(item.ok).toBe(true);
      if (item.ok) partialChunks.push(Array.from(item.value));
    }
    errHost.cancel(errCall);
    errHost.close();
    expect(partialChunks).toEqual([[0x01]]);
  });

  it('sets x-accel-buffering: no and flushes an initial keep-alive frame when earlyStreamCommitted is true', async () => {
    const env = createTestPipelineEnv();
    const sseOpSpace = defineSpace<
      Record<never, never>,
      { response: Result<OperationOk<Stream<string, OperationStreamError>>, OperationError<unknown>> }
    >();

    const encodeStage = createEncodeProtocolResponseStage({
      name: 'test:sse-early:encode-protocol-response',
      wrapNonJson: wrapNonJsonApiError,
      stream: {
        kind: 'sse',
        keepAliveFrame: SSE_COMMENT_KEEP_ALIVE_FRAME,
        createHandlers: () => ({
          panicLogMessage: 'test sse panic',
          onEvent: (event: string) => [sseFrame(event)],
          onError: () => [],
        }),
      },
    });

    const entry = compile(compose({
      name: 'test:sse-early',
      spaces: [gatewaySpace, sseOpSpace],
      request: {},
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        encodeStage,
        defineTerminal({
          name: 'test:emit-early-sse',
          response: {
            response: required<Result<OperationOk<Stream<string, OperationStreamError>>, OperationError<unknown>>>(),
            'inbound.http.earlyStreamCommitted': optional<boolean>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<string, OperationStreamError>>(scope, () => (async function* () {
              yield ok('hello');
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
              'inbound.http.earlyStreamCommitted': true,
            };
          },
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(entry, {}, env.services);
    const res = await call;
    const { head, body } = res['inbound.http.response'];

    expect(head.status).toBe(200);
    expect(getHeader(head.headers, 'content-type')).toBe('text/event-stream; charset=utf-8');
    expect(getHeader(head.headers, 'cache-control')).toBe('no-cache');
    expect(getHeader(head.headers, 'x-accel-buffering')).toBe('no');
    expect('inbound.http.earlyStreamCommitted' in res).toBe(false);
    if (body === null || !isStream(body)) throw new Error('expected stream');

    const chunks: string[] = [];
    for await (const item of host.open(body)) {
      expect(item.ok).toBe(true);
      if (item.ok) chunks.push(textDecoder.decode(item.value));
    }
    host.cancel(call);
    host.close();

    expect(chunks).toEqual([': keepalive\n\n', 'data: hello\n\n']);
  });
});
