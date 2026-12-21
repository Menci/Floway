import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

import { expect, test } from 'vitest';

import { nodeHttpContentEncoders } from '../src/http-content-encoders.ts';

test.each([
  ['zstd', zstdDecompressSync],
  ['br', brotliDecompressSync],
] as const)('encodes and round-trips catalog bytes with %s', async (coding, decompress) => {
  const encoder = nodeHttpContentEncoders.get(coding);
  expect(encoder).toBeDefined();
  const payload = new TextEncoder().encode(JSON.stringify({
    models: Array.from({ length: 12 }, (_, index) => ({
      slug: `model-${index}`,
      instructions: 'Floway model catalog payload '.repeat(40),
    })),
  }));
  const compressed = await encoder!(payload);
  expect(compressed.byteLength).toBeLessThan(payload.byteLength);
  expect(new Uint8Array(decompress(compressed))).toEqual(payload);
});
