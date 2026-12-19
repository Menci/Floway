import { gunzipSync, inflateSync } from 'node:zlib';

import { expect, test } from 'vitest';

import { getHttpContentEncoders, initHttpContentEncoders } from '../src/http-content-encoders.ts';

test('getHttpContentEncoders provides portable gzip and deflate codecs by default', async () => {
  const encoders = getHttpContentEncoders();
  const payload = new TextEncoder().encode('Floway portable response codec payload '.repeat(20));

  const gzipped = await encoders.get('gzip')!(payload);
  expect(new Uint8Array(gunzipSync(gzipped))).toEqual(payload);

  const deflated = await encoders.get('deflate')!(payload);
  expect(new Uint8Array(inflateSync(deflated))).toEqual(payload);
});

test('initHttpContentEncoders layers runtime codecs over the portable defaults', async () => {
  const previous = getHttpContentEncoders();
  const stub = async (bytes: Uint8Array) => bytes;
  initHttpContentEncoders(new Map([['zstd', stub]]));
  try {
    const encoders = getHttpContentEncoders();
    expect(encoders.get('zstd')).toBe(stub);
    expect(encoders.has('gzip')).toBe(true);
    expect(encoders.has('deflate')).toBe(true);
  } finally {
    initHttpContentEncoders(previous);
  }
});
