import { Duplex } from 'node:stream';
import { constants, createBrotliDecompress, createZstdDecompress } from 'node:zlib';

import type { HttpContentDecoders } from '@floway-dev/platform';

// Zstd decompression data error codes from ZstdStrerror in Node's zlib binding.
// Excludes memory-allocation and local API usage errors so those stay loud.
// https://github.com/nodejs/node/blob/aa4c77582be995286fc6e00aaf530dc7ade102a9/src/node_zlib.cc#L129-L135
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

// Node's native zlib, brotli, and zstd bindings expose wire decompression codes:
// - Brotli emits `"ERR_" + BrotliDecoderErrorString(err)` (`ERR__ERROR_FORMAT_*`,
//   `ERR__ERROR_DICTIONARY_NOT_SET`) and `Z_BUF_ERROR` on truncation.
//   https://github.com/nodejs/node/blob/aa4c77582be995286fc6e00aaf530dc7ade102a9/src/node_zlib.cc#L1443-L1446
// - Zstd emits `ZSTD_error_*` (via ZstdStrerror) or `ERR_ZSTD_DECOMPRESSION_FAILED`.
// - Deflate/gzip emit `Z_BUF_ERROR`, `Z_DATA_ERROR`, or `Z_NEED_DICT`.
//   https://github.com/nodejs/node/blob/60553651579ec33ca1aef9e1eedab2c3855f1f7e/src/node_zlib.cc#L1144-L1151
export const isNodeContentDataError = (cause: unknown): boolean => {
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
  isDataError: isNodeContentDataError,
});

// https://nodejs.org/api/zlib.html#zlibcreatebrotlidecompressoptions
// https://nodejs.org/api/zlib.html#zlibcreatezstddecompressoptions
export const nodeHttpContentDecoders: HttpContentDecoders = new Map([
  ['br', () => decoder(createBrotliDecompress())],
  ['zstd', () => decoder(createZstdDecompress())],
]);
