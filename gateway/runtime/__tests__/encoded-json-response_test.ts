import { brotliCompressSync, brotliDecompressSync, gunzipSync, inflateSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { expect, test } from 'vitest';

import { encodedJsonResponse, negotiateContentEncoding } from '../src/encoded-json-response.ts';
import { getHttpContentEncoders, initHttpContentEncoders } from '@floway-dev/platform';

test('negotiateContentEncoding handles RFC 9110 weights, aliases, wildcards, and exclusions', () => {
  const available = ['zstd', 'br', 'gzip', 'deflate'];

  expect(negotiateContentEncoding(null, available)).toBeNull();
  expect(negotiateContentEncoding('', available)).toBeNull();
  expect(negotiateContentEncoding('gzip, zstd', available)).toBe('zstd');
  expect(negotiateContentEncoding('gzip, zstd', ['gzip', 'deflate'])).toBe('gzip');
  expect(negotiateContentEncoding('x-gzip', ['gzip', 'deflate'])).toBe('gzip');
  expect(negotiateContentEncoding('gzip;q=1.0, zstd;q=0.5', available)).toBe('gzip');
  expect(negotiateContentEncoding('deflate;q=0.9, gzip;q=0.5', available)).toBe('deflate');
  expect(negotiateContentEncoding('zstd;q=0, gzip', available)).toBe('gzip');
  expect(negotiateContentEncoding('zstd;q=0, *', available)).toBe('br');
  expect(negotiateContentEncoding('*;q=0', available)).toBeNull();
  expect(negotiateContentEncoding('identity;q=1, gzip;q=0.5', available)).toBeNull();
  expect(negotiateContentEncoding('identity;q=0.5, gzip;q=0.5', available)).toBe('gzip');
  expect(negotiateContentEncoding('gzip;q=0.8', available)).toBe('gzip');
  expect(negotiateContentEncoding('lz4, snappy', available)).toBeNull();
  expect(negotiateContentEncoding('gzip;q=invalid, deflate', available)).toBe('deflate');
});

test('encodedJsonResponse compresses with gzip and deflate via portable platform encoders', async () => {
  const payload = { models: Array.from({ length: 20 }, (_, index) => ({ slug: `model-${index}`, instructions: 'repeat '.repeat(40) })) };

  const gzipResponse = await encodedJsonResponse(new Headers({ 'accept-encoding': 'gzip' }), payload);
  expect(gzipResponse.status).toBe(200);
  expect(gzipResponse.headers.get('content-encoding')).toBe('gzip');
  expect(gzipResponse.headers.get('vary')).toBe('Accept-Encoding');
  expect(gzipResponse.headers.get('content-type')).toBe('application/json');
  const gzipBytes = new Uint8Array(await gzipResponse.arrayBuffer());
  expect(gzipResponse.headers.get('content-length')).toBe(String(gzipBytes.byteLength));
  expect(JSON.parse(gunzipSync(gzipBytes).toString('utf8'))).toEqual(payload);

  const deflateResponse = await encodedJsonResponse(new Headers({ 'accept-encoding': 'deflate' }), payload);
  expect(deflateResponse.headers.get('content-encoding')).toBe('deflate');
  expect(deflateResponse.headers.get('vary')).toBe('Accept-Encoding');
  const deflateBytes = new Uint8Array(await deflateResponse.arrayBuffer());
  expect(deflateResponse.headers.get('content-length')).toBe(String(deflateBytes.byteLength));
  expect(JSON.parse(inflateSync(deflateBytes).toString('utf8'))).toEqual(payload);
});

test('encodedJsonResponse prefers registered zstd and br codecs when negotiated', async () => {
  const payload = { models: Array.from({ length: 10 }, (_, index) => ({ slug: `model-${index}`, prompt: 'catalog '.repeat(50) })) };
  const previous = getHttpContentEncoders();
  initHttpContentEncoders(new Map([
    ['zstd', async bytes => new Uint8Array(zstdCompressSync(bytes))],
    ['br', async bytes => new Uint8Array(brotliCompressSync(bytes))],
  ]));
  try {
    const zstdResponse = await encodedJsonResponse(new Headers({ 'accept-encoding': 'gzip, zstd' }), payload);
    expect(zstdResponse.headers.get('content-encoding')).toBe('zstd');
    expect(zstdResponse.headers.get('vary')).toBe('Accept-Encoding');
    const zstdBytes = new Uint8Array(await zstdResponse.arrayBuffer());
    expect(zstdResponse.headers.get('content-length')).toBe(String(zstdBytes.byteLength));
    expect(JSON.parse(zstdDecompressSync(zstdBytes).toString('utf8'))).toEqual(payload);

    const brResponse = await encodedJsonResponse(new Headers({ 'accept-encoding': 'gzip, br' }), payload);
    expect(brResponse.headers.get('content-encoding')).toBe('br');
    const brBytes = new Uint8Array(await brResponse.arrayBuffer());
    expect(JSON.parse(brotliDecompressSync(brBytes).toString('utf8'))).toEqual(payload);
  } finally {
    initHttpContentEncoders(previous);
  }
});

test('encodedJsonResponse leaves responses uncompressed when client does not accept a supported coding and preserves existing Vary tokens', async () => {
  const payload = { object: 'list', data: [] };
  const response = await encodedJsonResponse(
    new Headers({ 'accept-encoding': 'identity' }),
    payload,
    { headers: { vary: 'Origin' } },
  );
  expect(response.headers.get('content-encoding')).toBeNull();
  expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding');
  expect(await response.json()).toEqual(payload);
});
