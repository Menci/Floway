import { describe, expect, it } from 'vitest';

import {
  filterResponseHeaders,
  openaiApiErrorPayload,
  renderUpstreamErrorResponse,
} from '../../../../src/data-plane/pipelines/common/errors.ts';

describe('common/errors', () => {
  it('preserves upstream status, safe headers, and JSON bodies while normalizing content-type', () => {
    const jsonRendered = renderUpstreamErrorResponse(
      {
        source: 'upstream',
        status: 429,
        headers: [
          ['content-type', 'application/json; charset=utf-8'],
          ['retry-after', '30'],
          ['set-cookie', 'session=secret'],
          ['transfer-encoding', 'chunked'],
        ],
        body: { kind: 'json', value: { error: { message: 'slow down' } } },
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );

    expect(jsonRendered.head.status).toBe(429);
    expect(jsonRendered.body).toEqual({ kind: 'json', value: { error: { message: 'slow down' } } });
    expect(jsonRendered.head.headers).toContainEqual(['content-type', 'application/json; charset=utf-8']);
    expect(jsonRendered.head.headers).toContainEqual(['retry-after', '30']);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'set-cookie')).toBe(false);
    expect(jsonRendered.head.headers.some(([name]) => name.toLowerCase() === 'transfer-encoding')).toBe(false);

    const normalizedJson = renderUpstreamErrorResponse(
      {
        source: 'upstream',
        status: 400,
        headers: [['content-type', 'text/plain']],
        body: { kind: 'json', value: { error: { message: 'bad' } } },
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );
    expect(normalizedJson.head.status).toBe(400);
    expect(normalizedJson.head.headers).toContainEqual(['content-type', 'application/json']);
    expect(normalizedJson.body).toEqual({ kind: 'json', value: { error: { message: 'bad' } } });
  });

  it('wraps text and empty error bodies in the client JSON envelope and falls back to upstream head metadata', () => {
    const htmlRendered = renderUpstreamErrorResponse(
      {
        source: 'upstream',
        status: 503,
        headers: [['content-type', 'text/html'], ['x-trace', 'abc']],
        body: { kind: 'text', text: '<html>Service Unavailable</html>' },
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
        source: 'upstream',
        body: { kind: 'none' },
      },
      {
        head: { status: 504, headers: [['x-gateway-hop', 'edge-1']] },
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
