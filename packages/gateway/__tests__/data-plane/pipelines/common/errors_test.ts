import { describe, expect, it } from 'vitest';

import {
  filterResponseHeaders,
  isJsonBytes,
  openaiApiErrorBytes,
  renderUpstreamErrorResponse,
} from '../../../../src/data-plane/pipelines/common/errors.ts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('common/errors', () => {
  it('validates JSON error bytes against actual JSON syntax rather than trusting content-type blindly', () => {
    expect(isJsonBytes(utf8('{"error":{"message":"bad"}}'), 'application/json')).toBe(true);
    expect(isJsonBytes(utf8('{"error":{"message":"bad"}}'), 'text/plain')).toBe(true);
    expect(isJsonBytes(utf8('<html>502</html>'), 'application/json')).toBe(false);
    expect(isJsonBytes(utf8('Rate limit exceeded'), 'text/plain')).toBe(false);
    expect(isJsonBytes(null, 'application/json')).toBe(false);
    expect(isJsonBytes(new Uint8Array([0xff, 0xfe]), 'application/json')).toBe(false);
  });

  it('preserves upstream status, safe headers, and valid JSON bodies verbatim while wrapping non-JSON errors', () => {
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
        body: utf8('{"error":{"message":"slow down"}}'),
      },
      { wrapNonJson: text => ({ error: { message: text } }) },
    );

    expect(jsonRendered.status).toBe(429);
    expect(new TextDecoder().decode(jsonRendered.body)).toBe('{"error":{"message":"slow down"}}');
    expect(jsonRendered.headers).toContainEqual(['retry-after', '30']);
    expect(jsonRendered.headers.some(([name]) => name.toLowerCase() === 'set-cookie')).toBe(false);
    expect(jsonRendered.headers.some(([name]) => name.toLowerCase() === 'transfer-encoding')).toBe(false);

    const htmlRendered = renderUpstreamErrorResponse(
      {
        source: 'upstream',
        status: 503,
        headers: [['content-type', 'text/html'], ['x-trace', 'abc']],
        body: utf8('<html>Service Unavailable</html>'),
      },
      { wrapNonJson: (text, status) => ({ error: { type: 'upstream_error', status, message: text } }) },
    );

    expect(htmlRendered.status).toBe(503);
    expect(htmlRendered.headers).toContainEqual(['x-trace', 'abc']);
    expect(htmlRendered.headers).toContainEqual(['content-type', 'application/json']);
    expect(JSON.parse(new TextDecoder().decode(htmlRendered.body))).toEqual({
      error: { type: 'upstream_error', status: 503, message: '<html>Service Unavailable</html>' },
    });
  });

  it('filters blocked headers and encodes OpenAI API error payloads', () => {
    const filtered = filterResponseHeaders(
      [['content-type', 'application/json'], ['content-length', '10'], ['x-request-id', 'req_1']],
      { stripContentType: true },
    );
    expect(filtered).toEqual([['x-request-id', 'req_1']]);

    const bytes = openaiApiErrorBytes('bad model', 'invalid_request_error', { param: 'model', code: 'model_not_found' });
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      error: { message: 'bad model', type: 'invalid_request_error', param: 'model', code: 'model_not_found' },
    });
  });
});
