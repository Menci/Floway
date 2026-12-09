import { describe, expect, it } from 'vitest';

import {
  filterResponseHeaders,
  openaiApiErrorPayload,
  renderUpstreamErrorResponse,
} from '../../../../../src/data-plane/pipelines/common/lib/errors.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe('common/errors', () => {
  it('relays valid JSON UpstreamError bytes verbatim without parse/re-serialize and normalizes headers', () => {
    const rawJson = textEncoder.encode('{"id": 9007199254740993, "error": { "message": "slow down" }}');
    const jsonRendered = renderUpstreamErrorResponse(
      {
        kind: 'http',
        head: {
          status: 429,
          headers: [
            ['content-type', 'application/json; charset=utf-8'],
            ['retry-after', '30'],
            ['set-cookie', 'session=secret'],
            ['transfer-encoding', 'chunked'],
          ],
        },
        body: rawJson,
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );

    expect(jsonRendered.head.status).toBe(429);
    expect(jsonRendered.body.kind).toBe('bytes');
    if (jsonRendered.body.kind !== 'bytes') throw new Error('expected raw bytes body');
    expect(jsonRendered.body.bytes).toBe(rawJson);
    expect(textDecoder.decode(jsonRendered.body.bytes)).toBe('{"id": 9007199254740993, "error": { "message": "slow down" }}');
    expect(jsonRendered.head.headers).toContainEqual(['content-type', 'application/json; charset=utf-8']);
    expect(jsonRendered.head.headers).toContainEqual(['retry-after', '30']);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'set-cookie')).toBe(false);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'transfer-encoding')).toBe(false);

    const normalizedRaw = textEncoder.encode('{"error":{"message":"bad"}}');
    const normalizedJson = renderUpstreamErrorResponse(
      {
        kind: 'rejected',
        head: {
          status: 400,
          headers: [['content-type', 'text/plain']],
        },
        body: normalizedRaw,
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(normalizedJson.head.status).toBe(400);
    expect(normalizedJson.head.headers).toContainEqual(['content-type', 'application/json']);
    expect(normalizedJson.body).toEqual({ kind: 'bytes', bytes: normalizedRaw });
  });

  it('wraps text and empty error bodies in the client JSON envelope and rethrows transport errors', () => {
    const htmlRendered = renderUpstreamErrorResponse(
      {
        kind: 'http',
        head: {
          status: 503,
          headers: [['content-type', 'text/html'], ['x-trace', 'abc']],
        },
        body: textEncoder.encode('<html>Service Unavailable</html>'),
      },
      { wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text } }) },
    );

    expect(htmlRendered.head.status).toBe(503);
    expect(htmlRendered.head.headers).toContainEqual(['x-trace', 'abc']);
    expect(htmlRendered.head.headers).toContainEqual(['content-type', 'application/json']);
    expect(htmlRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { type: 'upstream_error', status: 503, message: '<html>Service Unavailable</html>' },
      },
    });

    const emptyRendered = renderUpstreamErrorResponse(
      {
        kind: 'http',
        head: { status: 504, headers: [['x-gateway-hop', 'edge-1']] },
        body: new Uint8Array(0),
      },
      {
        wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text || `HTTP ${status}` } }),
      },
    );

    expect(emptyRendered.head.status).toBe(504);
    expect(emptyRendered.head.headers).toContainEqual(['x-gateway-hop', 'edge-1']);
    expect(emptyRendered.head.headers).toContainEqual(['content-type', 'application/json']);
    expect(emptyRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { type: 'upstream_error', status: 504, message: 'HTTP 504' },
      },
    });

    const transportFailure = new Error('tcp reset');
    expect(() => renderUpstreamErrorResponse(
      { kind: 'transport', error: transportFailure },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toThrow(transportFailure);
  });

  it('filters blocked headers and constructs OpenAI API error payloads', () => {
    const filtered = filterResponseHeaders(
      [['content-type', 'application/json'], ['content-length', '10'], ['x-request-id', 'req_1']],
      { stripContentType: true },
    );
    expect(filtered).toEqual([['x-request-id', 'req_1']]);

    const payload = openaiApiErrorPayload('bad model', 'invalid_request_error', {
      param: 'model',
      code: 'model_not_found',
    });
    expect(payload).toEqual({
      error: { message: 'bad model', type: 'invalid_request_error', param: 'model', code: 'model_not_found' },
    });
  });
});
