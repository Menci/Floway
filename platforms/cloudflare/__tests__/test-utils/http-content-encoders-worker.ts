import assert from 'node:assert/strict';
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { initCloudflareStaticPlatform } from '../../src/bootstrap.ts';
import { cloudflareHttpContentEncoders } from '../../src/http-content-encoders.ts';
import { encodedJsonResponse } from '@floway-dev/gateway-runtime';

type Coding = 'br' | 'zstd';

const decompress = {
  br: brotliDecompressSync,
  zstd: zstdDecompressSync,
};

const catalog = {
  models: Array.from({ length: 12 }, (_, index) => ({
    slug: `model-${index}`,
    instructions: 'Floway model catalog payload '.repeat(40),
  })),
};

async function roundTrip(coding: Coding) {
  const encoder = cloudflareHttpContentEncoders.get(coding);
  assert.ok(encoder, `missing Cloudflare encoder for ${coding}`);
  const payload = new TextEncoder().encode(JSON.stringify(catalog));
  const compressed = await encoder(payload);
  assert.ok(compressed.byteLength < payload.byteLength, `expected ${coding} output to be smaller than raw payload`);
  assert.deepEqual(new Uint8Array(decompress[coding](compressed)), payload);
}

export const brRoundTrip = { test: () => roundTrip('br') };
export const zstdRoundTrip = { test: () => roundTrip('zstd') };

initCloudflareStaticPlatform();

// Exercise the same response reconstruction Hono performs when merging CORS headers.
export default new Hono()
  .use('*', cors())
  .get('/models', c => encodedJsonResponse(c.req.raw.headers, catalog));

// Cross a service binding so workerd sends the response and fetch decodes it once.
const catalogTest = (coding: 'gzip' | 'br' | 'identity') => ({
  async test(_controller: unknown, env: { CATALOG: { fetch: typeof fetch } }) {
    const response = await env.CATALOG.fetch('https://catalog.internal/models', {
      headers: { 'accept-encoding': coding },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), coding === 'identity' ? null : coding);
    assert.equal(response.headers.get('vary'), 'Accept-Encoding');
    assert.deepEqual(await response.json(), catalog);
  },
});

export const gzipCatalog = catalogTest('gzip');
export const brotliCatalog = catalogTest('br');
export const identityCatalog = catalogTest('identity');
