import { Duplex } from 'node:stream';
import { constants, createBrotliDecompress, createZstdDecompress } from 'node:zlib';

import type { HttpContentDecoders } from '@floway-dev/platform';

const ZSTD_DATA_ERROR_CODES = new Set([
  'ZSTD_error_prefix_unknown',
  'ZSTD_error_version_unsupported',
  'ZSTD_error_frameParameter_unsupported',
  'ZSTD_error_frameParameter_windowTooLarge',
  'ZSTD_error_corruption_detected',
  'ZSTD_error_checksum_wrong',
  'ZSTD_error_literals_headerWrong',
  'ZSTD_error_dictionary_corrupted',
  'ZSTD_error_dictionary_wrong',
  'ZSTD_error_srcSize_wrong',
]);

// Workers exposes these codecs through node:zlib, not DecompressionStream.
// Match the same zlib/brotli/zstd wire data error codes as Node's node_zlib.cc.
// https://developers.cloudflare.com/workers/runtime-apis/nodejs/zlib/
// https://github.com/cloudflare/workerd/blob/c889d1dd2322420cb5c58740dc28ab20b6a7f681/src/node/zlib.ts
// https://github.com/nodejs/node/blob/aa4c77582be995286fc6e00aaf530dc7ade102a9/src/node_zlib.cc#L1443-L1446
const isCloudflareContentDataError = (cause: unknown): boolean => {
  if (!(cause instanceof Error) || !('code' in cause) || typeof cause.code !== 'string') return false;
  return cause.code === 'Z_BUF_ERROR'
    || cause.code === 'Z_DATA_ERROR'
    || cause.code === 'ERR_ZSTD_DECOMPRESSION_FAILED'
    || cause.code.startsWith('ERR__ERROR_FORMAT_')
    || cause.code === 'ERR__ERROR_DICTIONARY_NOT_SET'
    || cause.code.startsWith('ERR_BROTLI_')
    || ZSTD_DATA_ERROR_CODES.has(cause.code)
    || (cause.code === 'Z_NEED_DICT' && 'errno' in cause && cause.errno === constants.Z_NEED_DICT);
};

const decoder = (stream: ReturnType<typeof createBrotliDecompress> | ReturnType<typeof createZstdDecompress>) => ({
  ...Duplex.toWeb(stream) as ReadableWritablePair<Uint8Array, Uint8Array>,
  isDataError: isCloudflareContentDataError,
});

export const cloudflareHttpContentDecoders: HttpContentDecoders = new Map([
  ['br', () => decoder(createBrotliDecompress())],
  ['zstd', () => decoder(createZstdDecompress())],
]);
