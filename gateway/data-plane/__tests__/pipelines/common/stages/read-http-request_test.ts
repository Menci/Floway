import { describe, expect, it } from 'vitest';

import {
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpResponseValue,
  readHttpRequestStage,
  serializeBufferedHttpResponseBody,
  type InboundHttpBodyReadError,
  type InboundHttpRequestBody,
  type InboundHttpResponseValue,
} from '../../../../src/pipelines/common/index.ts';
import { createTestPipelineEnv } from '../test-fixtures.ts';
import { encodeJsonBody } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe('readHttpRequestStage', () => {
  it('parses empty, raw-number JSON, malformed JSON, invalid UTF-8, and malformed multipart inbound HTTP bodies', async () => {
    const env = createTestPipelineEnv();
    const observedBodies: InboundHttpRequestBody[] = [];

    const entry = compile(compose({
      name: 'test:inbound-body-kinds',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [readHttpRequestStage, defineTerminal({
        name: 'test:inbound-body-kinds',
        request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async req => {
          observedBodies.push(req['inbound.http.body']);
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'application/json']] },
              encodeJsonBody({ ok: true }),
            ),
          };
        },
      })],
    }));

    const decode = async (payload: Uint8Array | string | null, contentType?: string) => {
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const raw = payload === null
        ? null
        : createStream<Result<Uint8Array, InboundHttpBodyReadError>>(host, () => (async function* () {
            const bytes = typeof payload === 'string' ? textEncoder.encode(payload) : payload;
            if (bytes.byteLength > 0) yield ok(bytes);
          })());
      const call = host.run(entry, {
        'inbound.http.url': 'http://localhost/v1/test',
        'inbound.http.method': 'POST',
        'inbound.http.headers': contentType === undefined ? [] : [['content-type', contentType]],
        'inbound.http.raw': raw,
      }, env.services);
      const res = await call;
      host.cancel(call);
      host.close();
      expect(res['inbound.http.response'].head.status).toBe(200);
      return observedBodies.at(-1)!;
    };

    expect(await decode(null)).toEqual({ kind: 'none' });
    expect(await decode(new Uint8Array(0))).toEqual({ kind: 'none' });

    const jsonParsed = await decode('{"big":9007199254740993,"ok":true}', 'application/json');
    expect(jsonParsed.kind).toBe('json');
    if (jsonParsed.kind !== 'json') throw new Error('expected json body');
    expect(textDecoder.decode(serializeBufferedHttpResponseBody(jsonParsed)!)).toBe('{"big":9007199254740993,"ok":true}');

    expect(await decode('{broken', 'application/json')).toEqual({ kind: 'invalid-json' });
    expect(await decode('   \n\t ', 'application/json')).toEqual({ kind: 'invalid-json' });
    expect(await decode(new Uint8Array([0xff, 0xfe, 0x41]))).toEqual({ kind: 'invalid-json' });
    expect(await decode('not-a-multipart-body', 'multipart/form-data; boundary=missing-boundary')).toEqual({
      kind: 'invalid-multipart',
    });
  });
});
