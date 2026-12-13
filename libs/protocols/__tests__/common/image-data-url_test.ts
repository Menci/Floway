import { expect, test } from 'vitest';

import { isBase64ImageDataUrl, parseBase64ImageDataUrl } from '../../src/common/image-data-url.ts';
import { createLazyText, lazy, type ExternalBlobRef } from '../../src/common/lazy-text.ts';

test('parseBase64ImageDataUrl normalizes valid image media types', () => {
  expect(parseBase64ImageDataUrl('data:IMAGE/PNG;charset=binary;base64,AQID')).toEqual({
    mimeType: 'image/png',
    base64: 'AQID',
  });
});

test('parseBase64ImageDataUrl rejects media type near matches', () => {
  expect(parseBase64ImageDataUrl('data:imager/png;base64,AQID')).toBeNull();
});

test('isBase64ImageDataUrl inspects inline LazyText data URL prefixes without loading blobs', () => {
  const blob: ExternalBlobRef = {
    fileKey: 'img-blob',
    encoding: 'base64-binary',
    rawByteLength: 3,
    textByteLength: 4,
    jsonEscapedByteLength: 4,
    sha256: '0'.repeat(64),
    jsonEscapedPolyHash: { hash: 1n, byteLength: 4 },
  };
  const lazyPayload = createLazyText([{ kind: 'blob', blob }]);

  expect(isBase64ImageDataUrl('data:image/png;base64,AQID')).toBe(true);
  expect(isBase64ImageDataUrl(lazy`data:IMAGE/PNG;charset=binary;base64,${lazyPayload}`)).toBe(true);
  expect(isBase64ImageDataUrl(lazy`data:text/plain;base64,${lazyPayload}`)).toBe(false);
  expect(isBase64ImageDataUrl(lazyPayload)).toBe(false);
});
