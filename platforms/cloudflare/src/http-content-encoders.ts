import { promisify } from 'node:util';
import { brotliCompress, constants, zstdCompress } from 'node:zlib';

import type { HttpContentEncoders } from '@floway-dev/platform';

const brotliCompressAsync = promisify(brotliCompress);
const zstdCompressAsync = promisify(zstdCompress);

// Quality 4 keeps dynamic JSON encoding in the single-digit millisecond range
// while staying close to Brotli's maximum ratio; quality 11 (the default) is
// tuned for offline static assets.
const BROTLI_DYNAMIC_QUALITY = 4;

const toUint8Array = (buffer: Buffer): Uint8Array =>
  new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

// Workers exposes these codecs through node:zlib, not CompressionStream.
// https://developers.cloudflare.com/workers/runtime-apis/nodejs/zlib/
// https://github.com/cloudflare/workerd/blob/main/src/node/zlib.ts
export const cloudflareHttpContentEncoders: HttpContentEncoders = new Map([
  ['zstd', async bytes => toUint8Array(await zstdCompressAsync(bytes))],
  ['br', async bytes => toUint8Array(await brotliCompressAsync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_DYNAMIC_QUALITY },
  }))],
]);
