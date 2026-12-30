import { describe, expect, it } from 'vitest';

import {
  createEncodeProtocolResponseStage,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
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
  required,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type HttpTransportFailure,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
} from '@floway-dev/upstream';

describe('createEncodeProtocolResponseStage', () => {
  it('streams raw byte streams directly while filtering hop-by-hop headers, preserving content-type, and propagating mid-stream transport failures', async () => {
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
    expect(isStream(body)).toBe(true);
    if (!isStream(body)) throw new Error('expected stream');

    const chunks: number[][] = [];
    for await (const item of host.open(body)) {
      expect(item.ok).toBe(true);
      if (item.ok) chunks.push(Array.from(item.value));
    }
    host.cancel(call);
    host.close();

    expect(chunks).toEqual([[0xff, 0xfb, 0x90], [0x00, 0x01]]);

    const upstreamError = new Error('upstream reset');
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
                error: { kind: 'transport', error: upstreamError },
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
    if (!isStream(errBody)) throw new Error('expected stream');
    const items: Array<Result<number[], HttpTransportFailure>> = [];
    for await (const item of errHost.open(errBody)) {
      items.push(item.ok ? ok(Array.from(item.value)) : item);
    }
    errHost.cancel(errCall);
    errHost.close();
    expect(items).toEqual([
      ok([0x01]),
      err({ kind: 'transport', error: upstreamError }),
    ]);
  });
});
