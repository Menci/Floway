import { describe, expect, it } from 'vitest';

import {
  filterResponseHeaders,
  panicHttpStatus,
  protocolError,
  renderOperationErrorResponse,
} from '../../../../src/pipelines/common/lib/errors.ts';
import { encodeBufferedHttpResponseValue } from '../../../../src/pipelines/common/lib/http-response.ts';
import { HttpTransportError } from '@floway-dev/http';
import { encodeJsonBody, parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import { ProxyDialError } from '@floway-dev/proxy';
import { UpstreamContractError } from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

describe('common/errors', () => {
  it('renders raw JSON operation errors preserving raw numbers and normalizes headers', () => {
    const parsedJson = parseJSONWithRawNumbers('{"id": 9007199254740993, "error": { "message": "slow down" }}');
    const jsonRendered = renderOperationErrorResponse(
      {
        kind: 'raw',
        head: {
          status: 429,
          headers: [
            ['content-type', 'application/json; charset=utf-8'],
            ['retry-after', '30'],
            ['set-cookie', 'session=secret'],
            ['transfer-encoding', 'chunked'],
          ],
        },
        body: { kind: 'json', value: parsedJson },
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );

    expect(jsonRendered.head.status).toBe(429);
    expect(jsonRendered.body.kind).toBe('json');
    if (jsonRendered.body.kind !== 'json') throw new Error('expected json body');
    expect(textDecoder.decode(encodeJsonBody(jsonRendered.body.value))).toBe('{"id":9007199254740993,"error":{"message":"slow down"}}');
    const jsonHeaders = encodeBufferedHttpResponseValue(jsonRendered.head, jsonRendered.body).head.headers;
    expect(jsonHeaders).toContainEqual(['content-type', 'application/json; charset=utf-8']);
    expect(jsonHeaders).toContainEqual(['retry-after', '30']);
    expect(jsonHeaders.some(([name]) => name.toLowerCase() === 'set-cookie')).toBe(false);
    expect(jsonHeaders.some(([name]) => name.toLowerCase() === 'transfer-encoding')).toBe(false);

    const normalizedJson = renderOperationErrorResponse(
      {
        kind: 'raw',
        head: {
          status: 400,
          headers: [['content-type', 'text/plain']],
        },
        body: { kind: 'json', value: { error: { message: 'bad' } } },
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(normalizedJson.head.status).toBe(400);
    expect(encodeBufferedHttpResponseValue(normalizedJson.head, normalizedJson.body).head.headers).toContainEqual(['content-type', 'application/json']);
    expect(normalizedJson.body).toEqual({ kind: 'json', value: { error: { message: 'bad' } } });
  });

  it('renders protocol, raw text/empty, aborted, and transport operation errors', () => {
    const protocol = protocolError(
      404,
      openaiErrorBody('bad model', 'invalid_request_error', {
        param: 'model',
        code: 'model_not_found',
      }),
      [['content-type', 'text/plain'], ['x-trace', 'p1']],
    );
    expect(protocol.ok).toBe(false);
    expect(protocol.error.kind).toBe('protocol');
    if (protocol.error.kind === 'protocol') {
      expect(protocol.error.head).toEqual({
        status: 404,
        headers: [['content-type', 'text/plain'], ['x-trace', 'p1']],
      });
    }
    const protocolRendered = renderOperationErrorResponse(
      protocol.error,
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(protocolRendered.head.status).toBe(404);
    expect(protocolRendered.head.headers).toEqual([['x-trace', 'p1']]);
    expect(encodeBufferedHttpResponseValue(protocolRendered.head, protocolRendered.body).head.headers).toEqual([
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
      {
        kind: 'raw',
        head: {
          status: 503,
          headers: [['content-type', 'text/html'], ['x-trace', 'abc']],
        },
        body: { kind: 'text', text: '<html>Service Unavailable</html>' },
      },
      { wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text } }) },
    );

    expect(htmlRendered.head.status).toBe(503);
    expect(htmlRendered.head.headers).toEqual([['x-trace', 'abc']]);
    expect(encodeBufferedHttpResponseValue(htmlRendered.head, htmlRendered.body).head.headers).toEqual([
      ['x-trace', 'abc'],
      ['content-type', 'application/json'],
    ]);
    expect(htmlRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { type: 'upstream_error', status: 503, message: '<html>Service Unavailable</html>' },
      },
    });

    const emptyRendered = renderOperationErrorResponse(
      {
        kind: 'raw',
        head: { status: 504, headers: [['x-gateway-hop', 'edge-1']] },
        body: { kind: 'none' },
      },
      {
        wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text || `HTTP ${status}` } }),
      },
    );

    expect(emptyRendered.head.status).toBe(504);
    expect(emptyRendered.head.headers).toEqual([['x-gateway-hop', 'edge-1']]);
    expect(encodeBufferedHttpResponseValue(emptyRendered.head, emptyRendered.body).head.headers).toEqual([
      ['x-gateway-hop', 'edge-1'],
      ['content-type', 'application/json'],
    ]);
    expect(emptyRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { type: 'upstream_error', status: 504, message: 'HTTP 504' },
      },
    });

    const bytesRendered = renderOperationErrorResponse(
      {
        kind: 'raw',
        head: { status: 502, headers: [['content-type', 'application/octet-stream'], ['x-trace', 'bin']] },
        body: { kind: 'bytes', bytes: new Uint8Array([0xff, 0x42, 0x61, 0x64]) },
      },
      { wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text } }) },
    );
    expect(bytesRendered.head.status).toBe(502);
    expect(bytesRendered.head.headers).toEqual([['x-trace', 'bin']]);
    expect(encodeBufferedHttpResponseValue(bytesRendered.head, bytesRendered.body).head.headers).toEqual([
      ['x-trace', 'bin'],
      ['content-type', 'application/json'],
    ]);
    expect(bytesRendered.body).toEqual({
      kind: 'json',
      value: {
        error: { type: 'upstream_error', status: 502, message: '\ufffdBad' },
      },
    });

    expect(renderOperationErrorResponse(
      { kind: 'aborted' },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toEqual({
      head: { status: 499, headers: [] },
      body: { kind: 'none' },
    });

    const transportFailure = new Error('tcp reset');
    expect(() => renderOperationErrorResponse(
      { kind: 'transport', error: transportFailure },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toThrow(transportFailure);

    expect(() => renderOperationErrorResponse(
      { kind: 'transport', head: { status: 200, headers: [] }, error: transportFailure },
      { wrapNonJson: text => ({ error: { message: text } }) },
    )).toThrow(transportFailure);
  });

  it('filters blocked headers with optional content-type stripping', () => {
    const filtered = filterResponseHeaders(
      [['content-type', 'application/json'], ['content-length', '10'], ['x-request-id', 'req_1']],
      { stripContentType: true },
    );
    expect(filtered).toEqual([['x-request-id', 'req_1']]);
  });

  it('maps upstream transport and contract failures to 502 and local panics to 500', () => {
    const transport = new HttpTransportError(new Error('reset'));
    const dial = new ProxyDialError('refused', 'tcp-connect');
    expect(panicHttpStatus(transport)).toBe(502);
    expect(panicHttpStatus(dial)).toBe(502);
    expect(panicHttpStatus(new AggregateError([transport, dial]))).toBe(502);
    expect(panicHttpStatus(new UpstreamContractError('bad upstream payload', {
      status: 200,
      contentType: 'application/json',
      bodySnippet: '{}',
    }))).toBe(502);

    expect(panicHttpStatus(new Error('local bug'))).toBe(500);
    expect(panicHttpStatus(new ProxyDialError('bad config', 'config'))).toBe(500);
    expect(panicHttpStatus(new DOMException('stray abort', 'AbortError'))).toBe(500);
    expect(panicHttpStatus('non-error')).toBe(500);
  });
});
