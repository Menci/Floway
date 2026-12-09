import { describe, expect, it } from 'vitest';

import {
  filterResponseHeaders,
  protocolErrorResponse,
  renderOperationErrorResponse,
} from '../../../../../src/data-plane/pipelines/common/lib/errors.ts';
import { err, ok } from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  openaiErrorBody,
  parseJSONWithRawNumbers,
} from '@floway-dev/protocols/common';

const textDecoder = new TextDecoder();

describe('common/errors', () => {
  it('renders raw JSON operation errors preserving raw numbers and normalizes headers', () => {
    const parsedJson = parseJSONWithRawNumbers('{"id": 9007199254740993, "error": { "message": "slow down" }}');
    const jsonRendered = renderOperationErrorResponse(
      ok({
        status: 429,
        headers: [
          ['content-type', 'application/json; charset=utf-8'],
          ['retry-after', '30'],
          ['set-cookie', 'session=secret'],
          ['transfer-encoding', 'chunked'],
        ],
      }),
      { kind: 'raw', body: { kind: 'json', value: parsedJson } },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );

    expect(jsonRendered.head.status).toBe(429);
    expect(jsonRendered.body.kind).toBe('json');
    if (jsonRendered.body.kind !== 'json') throw new Error('expected json body');
    expect(textDecoder.decode(encodeJsonBody(jsonRendered.body.value))).toBe('{"id":9007199254740993,"error":{"message":"slow down"}}');
    expect(jsonRendered.head.headers).toContainEqual(['content-type', 'application/json; charset=utf-8']);
    expect(jsonRendered.head.headers).toContainEqual(['retry-after', '30']);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'set-cookie')).toBe(false);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'transfer-encoding')).toBe(false);

    const normalizedJson = renderOperationErrorResponse(
      ok({
        status: 400,
        headers: [['content-type', 'text/plain']],
      }),
      { kind: 'raw', body: { kind: 'json', value: { error: { message: 'bad' } } } },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(normalizedJson.head.status).toBe(400);
    expect(normalizedJson.head.headers).toContainEqual(['content-type', 'application/json']);
    expect(normalizedJson.body).toEqual({ kind: 'json', value: { error: { message: 'bad' } } });
  });

  it('renders protocol, raw text/empty, aborted, and transport operation errors', () => {
    const protocol = protocolErrorResponse(
      404,
      openaiErrorBody('bad model', 'invalid_request_error', {
        param: 'model',
        code: 'model_not_found',
      }),
      [['content-type', 'text/plain'], ['x-trace', 'p1']],
    );
    expect(protocol.response.ok).toBe(false);
    if (protocol.response.ok) throw new Error('expected error response');
    const protocolRendered = renderOperationErrorResponse(
      protocol['outbound.http.head'],
      protocol.response.error,
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(protocolRendered.head.status).toBe(404);
    expect(protocolRendered.head.headers).toEqual([
      ['x-trace', 'p1'],
      ['content-type', 'application/json'],
    ]);
    expect(protocolRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { message: 'bad model', type: 'invalid_request_error', param: 'model', code: 'model_not_found' },
      },
    });

    const htmlRendered = renderOperationErrorResponse(
      ok({
        status: 503,
        headers: [['content-type', 'text/html'], ['x-trace', 'abc']],
      }),
      { kind: 'raw', body: { kind: 'text', text: '<html>Service Unavailable</html>' } },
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

    const emptyRendered = renderOperationErrorResponse(
      ok({ status: 504, headers: [['x-gateway-hop', 'edge-1']] }),
      { kind: 'raw', body: { kind: 'none' } },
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

    expect(renderOperationErrorResponse(
      err({ kind: 'aborted' }),
      { kind: 'aborted' },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toEqual({
      head: { status: 499, headers: [] },
      body: { kind: 'none' },
    });

    const transportFailure = new Error('tcp reset');
    expect(() => renderOperationErrorResponse(
      err({ kind: 'transport', error: transportFailure }),
      { kind: 'transport', error: transportFailure },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toThrow(transportFailure);

    expect(() => renderOperationErrorResponse(
      err({ kind: 'transport', error: transportFailure }),
      { kind: 'protocol', error: { error: { message: 'missing head' } } },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toThrow('without outbound.http.head');
  });

  it('filters blocked headers with optional content-type stripping', () => {
    const filtered = filterResponseHeaders(
      [['content-type', 'application/json'], ['content-length', '10'], ['x-request-id', 'req_1']],
      { stripContentType: true },
    );
    expect(filtered).toEqual([['x-request-id', 'req_1']]);
  });
});
