import { expect, test } from 'vitest';

import {
  createInternalOpenAIResponsesHasher,
  createOpenAIResponsesContentHasher,
} from '../../src/openai-responses/hash.ts';
import {
  createLazyText,
  encodeBase64,
  parseJSONWithRawNumbers,
} from '@floway-dev/protocols/common';

const SECRET_A = 'aa'.repeat(32);
const SECRET_B = 'bb'.repeat(32);

test('produces keyed v2 content hashes invariant to object key order and omitted keys', () => {
  const hasherA = createOpenAIResponsesContentHasher(SECRET_A);
  const hasherB = createOpenAIResponsesContentHasher(SECRET_B);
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

  const hashA = hasherA.hashJson(left);
  expect(hashA).toMatch(/^v2:[0-9a-f]{64}$/);
  expect(hasherA.hashJson(right)).toBe(hashA);
  expect(hasherB.hashJson(left)).not.toBe(hashA);
});

test('hashes LazyText values identically to their flat loaded strings in O(1) and rejects blobs without jsonEscapedHash', () => {
  const hasher = createInternalOpenAIResponsesHasher(SECRET_A);
  const rawBytes = new Uint8Array(64 * 1024);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = (i * 31) & 0xff;
  const b64 = encodeBase64(rawBytes);
  const b64Hash = hasher.digestBase64(b64);

  const utf8Body = `line 1 "quoted" \\ slash\n中文😀${'x'.repeat(40_000)}`;
  const utf8Digest = hasher.digestUtf8JsonEscaped(utf8Body);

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
        jsonEscapedHash: b64Hash,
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
        jsonEscapedByteLength: utf8Digest.jsonEscapedByteLength,
        sha256: '11'.repeat(32),
        jsonEscapedHash: utf8Digest.jsonEscapedHash,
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

  expect(hasher.hashJson(lazyItem)).toBe(hasher.hashJson(flatItem));

  const missingHashLazy = createLazyText([
    {
      kind: 'blob',
      blob: {
        fileKey: 'blob-unhashed',
        encoding: 'utf8',
        rawByteLength: 4,
        textByteLength: 4,
        jsonEscapedByteLength: 4,
        sha256: '22'.repeat(32),
      },
    },
  ]);
  expect(() => hasher.hashJson({ text: missingHashLazy })).toThrow('has no precomputed jsonEscapedHash');
});
