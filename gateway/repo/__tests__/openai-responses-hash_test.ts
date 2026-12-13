import { expect, test } from 'vitest';

import { hashOpenAIResponsesJson } from '../src/openai-responses-hash.ts';
import {
  createPolyHasher,
  derivePolyHashKey,
  hashUtf8String,
} from '@floway-dev/poly-hash';
import {
  createLazyText,
  encodeBase64,
  parseJSONWithRawNumbers,
  writeJsonStringContent,
} from '@floway-dev/protocols/common';

const KEY_A = derivePolyHashKey('hash-test-secret-a', 'floway:egress-prefix:v2');
const KEY_B = derivePolyHashKey('hash-test-secret-b', 'floway:egress-prefix:v2');

test('produces keyed v2 Poly130 digests invariant to object key order and omitted keys', () => {
  const left = {
    z: 1,
    a: 2,
    omitted: undefined,
    nested: { second: true, first: null },
    array: [undefined, Number.NaN, Number.POSITIVE_INFINITY, -0, 1e21, parseJSONWithRawNumbers('1.00')],
    unicode: '中文😀\ud800',
    escaped: '\b\f\n\r\t"\\',
  };
  const right = {
    escaped: '\b\f\n\r\t"\\',
    unicode: '中文😀\ud800',
    array: [null, null, null, 0, 1e21, parseJSONWithRawNumbers('1.00')],
    nested: { first: null, second: true },
    a: 2,
    z: 1,
  };

  const hashA = hashOpenAIResponsesJson(left, KEY_A);
  expect(hashA).toMatch(/^v2:[0-9a-f]{64}$/);
  expect(hashOpenAIResponsesJson(right, KEY_A)).toBe(hashA);
  expect(hashOpenAIResponsesJson(left, KEY_B)).not.toBe(hashA);
});

test('hashes LazyText values identically to their flat materialized strings in O(1)', () => {
  const rawBytes = new Uint8Array(64 * 1024);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = (i * 31) & 0xff;
  const b64 = encodeBase64(rawBytes);
  const b64Digest = hashUtf8String(KEY_A, b64);

  const utf8Body = `line 1 "quoted" \\ slash\n中文😀${'x'.repeat(40_000)}`;
  const utf8Hasher = createPolyHasher(KEY_A);
  writeJsonStringContent(utf8Body, chunk => {
    utf8Hasher.updateUtf8String(chunk);
  });
  const utf8Digest = utf8Hasher.digest();

  const lazyImageUrl = createLazyText([
    { kind: 'inline', text: 'data:image/png;base64,' },
    {
      kind: 'blob',
      blob: {
        fileKey: 'blob-img',
        encoding: 'base64-binary',
        rawByteLength: rawBytes.byteLength,
        textByteLength: b64.length,
        jsonEscapedByteLength: b64.length,
        sha256: '00'.repeat(32),
        jsonEscapedPolyHash: b64Digest,
      },
    },
  ]);
  const lazyText = createLazyText([
    { kind: 'inline', text: '<external_tool>' },
    {
      kind: 'blob',
      blob: {
        fileKey: 'blob-utf8',
        encoding: 'utf8',
        rawByteLength: new TextEncoder().encode(utf8Body).byteLength,
        textByteLength: new TextEncoder().encode(utf8Body).byteLength,
        jsonEscapedByteLength: utf8Digest.byteLength,
        sha256: '11'.repeat(32),
        jsonEscapedPolyHash: utf8Digest,
      },
    },
    { kind: 'inline', text: '</external_tool>' },
  ]);

  const flatItem = {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_image', image_url: `data:image/png;base64,${b64}` },
      { type: 'input_text', text: `<external_tool>${utf8Body}</external_tool>` },
    ],
  };
  const lazyItem = {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_image', image_url: lazyImageUrl },
      { type: 'input_text', text: lazyText },
    ],
  };

  expect(hashOpenAIResponsesJson(lazyItem, KEY_A)).toBe(hashOpenAIResponsesJson(flatItem, KEY_A));
});
