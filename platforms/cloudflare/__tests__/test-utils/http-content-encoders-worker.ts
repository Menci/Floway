import assert from 'node:assert/strict';
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

import { cloudflareHttpContentEncoders } from '../../src/http-content-encoders.ts';

type Coding = 'br' | 'zstd';

const decompress = {
  br: brotliDecompressSync,
  zstd: zstdDecompressSync,
};

async function roundTrip(coding: Coding) {
  const encoder = cloudflareHttpContentEncoders.get(coding);
  assert.ok(encoder, `missing Cloudflare encoder for ${coding}`);
  const payload = new TextEncoder().encode(JSON.stringify({
    models: Array.from({ length: 12 }, (_, index) => ({
      slug: `model-${index}`,
      instructions: 'Floway model catalog payload '.repeat(40),
    })),
  }));
  const compressed = await encoder(payload);
  assert.ok(compressed.byteLength < payload.byteLength, `expected ${coding} output to be smaller than raw payload`);
  assert.deepEqual(new Uint8Array(decompress[coding](compressed)), payload);
}

export const brRoundTrip = { test: () => roundTrip('br') };
export const zstdRoundTrip = { test: () => roundTrip('zstd') };
