import { expect, test } from 'vitest';

import {
  createInternalOpenAIResponsesHasher,
  createOpenAIResponsesContentHasher,
} from '../../src/openai-responses/hash.ts';
import { createLazyText, encodeBase64, parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import { writeValueToHashStream } from '@floway-dev/protocols/openai-responses';

const SECRET_A = 'aa'.repeat(32);
const SECRET_B = 'bb'.repeat(32);

test('produces keyed v3 content hashes invariant to object key order and omitted keys', () => {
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

  const hashA = hasherA.hashValue(left);
  expect(hashA).toMatch(/^v3:[0-9a-f]{64}$/);
  expect(hasherA.hashValue(right)).toBe(hashA);
  expect(hasherB.hashValue(left)).not.toBe(hashA);

  // Domain-separated from bare incremental canonical streams (e.g. prefix chains).
  const rawStream = hasherA.incrementalHasher.create();
  writeValueToHashStream(left, rawStream);
  expect(rawStream.finalize()).not.toBe(hashA);
});

test('hashes LazyText values identically to their flat loaded strings via raw UTF-8 splicing in O(1) and rejects blobs without textHash', () => {
  const hasher = createInternalOpenAIResponsesHasher(SECRET_A);
  const rawBytes = new Uint8Array(64 * 1024);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = (i * 31) & 0xff;
  const b64 = encodeBase64(rawBytes);
  const b64Hash = hasher.digestText(b64);

  const utf8Body = `line 1 "quoted" \\ slash\n\u0000\u0007中文😀${'x'.repeat(40_000)}`;
  const utf8Bytes = new TextEncoder().encode(utf8Body);
  const utf8Hash = hasher.digestBytes(utf8Bytes);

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
        textHash: b64Hash,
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
        rawByteLength: utf8Bytes.byteLength,
        textByteLength: utf8Bytes.byteLength,
        jsonEscapedByteLength: new TextEncoder().encode(JSON.stringify(utf8Body).slice(1, -1)).byteLength,
        sha256: '11'.repeat(32),
        textHash: utf8Hash,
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

  expect(hasher.hashValue(lazyItem)).toBe(hasher.hashValue(flatItem));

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
  expect(() => hasher.hashValue({ text: missingHashLazy })).toThrow();
});

test('assertSameItem skips rehashing identical payload references while still rejecting metadata and payload collisions', () => {
  const hasher = createOpenAIResponsesContentHasher(SECRET_A);
  const unhashableLazy = createLazyText([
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
  const sharedPayload = { item: { type: 'message', content: unhashableLazy } };
  const baseRow = {
    id: 'msg_1',
    apiKeyId: 'key_1',
    payload: sharedPayload,
    itemHash: 'v3:item-hash',
    refreshedAt: 1_000,
  };

  // Same payload object reference (e.g. shallow copy with updated refreshedAt) skips hashing.
  expect(() => hasher.assertSameItem(baseRow, { ...baseRow, refreshedAt: 2_000 })).not.toThrow();
  expect(() => hasher.assertSameItem(baseRow, { ...baseRow, id: 'msg_2' })).toThrow('item id collision');
  expect(() => hasher.assertSameItem(baseRow, { ...baseRow, apiKeyId: 'key_2' })).toThrow('item id collision');
  expect(() => hasher.assertSameItem(baseRow, { ...baseRow, itemHash: 'v3:other' })).toThrow('item id collision');

  const normalItem = { type: 'message', id: 'msg_2', content: 'hello' };
  const left = {
    id: 'msg_2',
    apiKeyId: 'key_1',
    payload: { item: normalItem },
    itemHash: hasher.hashValue(normalItem),
    refreshedAt: 1_000,
  };
  expect(() => hasher.assertSameItem(left, { ...left, payload: { item: { ...normalItem } } })).not.toThrow();
  expect(() => hasher.assertSameItem(left, {
    ...left,
    payload: { item: { ...normalItem, content: 'changed' } },
  })).toThrow('item id collision');
});
