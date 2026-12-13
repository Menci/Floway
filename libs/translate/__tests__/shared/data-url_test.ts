import { expect, test } from 'vitest';

import { isDataURL, parseDataURL, toBase64DataURL, urlScheme } from '../../src/shared/data-url.ts';
import { TranslateInputException } from '../../src/shared/input-error.ts';
import { createLazyText, isLazyText } from '@floway-dev/protocols/common';

const fakeBlob = (encoding: 'utf8' | 'base64-binary' = 'base64-binary') => ({
  fileKey: 'blobs/test.bin',
  encoding,
  rawByteLength: 3,
  textByteLength: 4,
  jsonEscapedByteLength: 4,
  sha256: 'a'.repeat(64),
  jsonEscapedPolyHash: { hash: 1n, byteLength: 4 },
});

test('decodes base64 and percent-encoded data URLs including case-insensitive schemes and empty media types', () => {
  expect(isDataURL('DATA:image/png;base64,aGVsbG8=')).toBe(true);
  expect(isDataURL('https://example.com/a.png')).toBe(false);
  expect(parseDataURL('DATA:image/png;base64,aGVsbG8=')).toEqual({
    media_type: 'image/png',
    data: 'aGVsbG8=',
  });
  expect(parseDataURL('data:image/png;base64,aGVsbG8%3D')).toEqual({
    media_type: 'image/png',
    data: 'aGVsbG8=',
  });
  expect(parseDataURL('data:;charset=utf-8,hello%20world')).toEqual({
    media_type: 'text/plain;charset=utf-8',
    data: btoa('hello world'),
  });
  expect(parseDataURL('data:,hi')).toEqual({
    data: btoa('hi'),
  });
  expect(() => parseDataURL('https://example.com/a.png')).toThrow(TranslateInputException);
});

test('splits and reassembles LazyText base64 data URLs without materialization', () => {
  const rawBase64 = createLazyText([{ kind: 'blob', blob: fakeBlob('base64-binary') }]);
  expect(isLazyText(rawBase64)).toBe(true);
  expect(isDataURL(rawBase64)).toBe(false);

  const lazyDataUrl = toBase64DataURL('image/png', rawBase64);
  expect(isLazyText(lazyDataUrl)).toBe(true);
  expect(isDataURL(lazyDataUrl)).toBe(true);
  expect(urlScheme(lazyDataUrl)).toBe('data');

  const parsed = parseDataURL(lazyDataUrl);
  expect(parsed.media_type).toBe('image/png');
  expect(isLazyText(parsed.data)).toBe(true);
  expect(parsed.data).toEqual(rawBase64);

  const withParams = createLazyText([
    { kind: 'inline', text: 'DATA:image/png;charset=utf-8;base64,' },
    { kind: 'blob', blob: fakeBlob('base64-binary') },
  ]);
  expect(isDataURL(withParams)).toBe(true);
  const parsedWithParams = parseDataURL(withParams);
  expect(parsedWithParams.media_type).toBe('image/png;charset=utf-8');
  expect(isLazyText(parsedWithParams.data)).toBe(true);

  const lazyHttps = createLazyText([
    { kind: 'inline', text: 'https://example.com/' },
    { kind: 'blob', blob: fakeBlob('utf8') },
  ]);
  expect(isDataURL(lazyHttps)).toBe(false);
  expect(urlScheme(lazyHttps)).toBe('https');
  expect(() => parseDataURL(lazyHttps)).toThrow(TranslateInputException);
});
