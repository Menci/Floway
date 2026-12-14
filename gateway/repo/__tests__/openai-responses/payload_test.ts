import { expect, test, vi } from 'vitest';

import { createInternalOpenAIResponsesHasher } from '../../src/openai-responses/hash.ts';
import {
  BLOB_SPILL_THRESHOLD_BYTES,
  parseStoredOpenAIResponsesPayload,
  prepareStoredOpenAIResponsesPayload,
  writePreparedStoredOpenAIResponsesPayload,
} from '../../src/openai-responses/payload.ts';
import { initFileStore } from '@floway-dev/platform';
import {
  createLazyText,
  encodeBase64,
  isLazyText,
  unspillAllLazyText,
  type LazyText,
} from '@floway-dev/protocols/common';
import { MemoryFileStore } from '@floway-dev/test-utils';

const SPILL_HASHER = createInternalOpenAIResponsesHasher('33'.repeat(32));

const makeLargeBase64 = (rawBytes: number, seed: number): string => {
  const bytes = new Uint8Array(rawBytes);
  for (let i = 0; i < rawBytes; i++) bytes[i] = (i * 17 + seed) & 0xff;
  return encodeBase64(bytes);
};

const makeLargeIncompressibleSkeleton = (): Record<string, unknown> => ({
  type: 'message',
  id: 'msg_big_skeleton',
  role: 'user',
  // Many distinct short (< 32 KiB) high-entropy keys/values so the skeleton
  // itself stays inline-only yet compresses above 64 KiB.
  content: Array.from({ length: 3_500 }, (_, i) => ({
    type: 'input_text',
    text: `${i}:${crypto.randomUUID()}`,
  })),
});

test('ignores legacy pre-v3 OpenAI Responses payloads by returning null', async () => {
  initFileStore(new MemoryFileStore());
  const legacyV1Descriptor = JSON.stringify({
    version: 1,
    storage: 'inline',
    encoding: 'gzip',
    payload: 'H4sIAAAAAAAAE0XKOwrAMAwE0btsrRPoMsHEizHEHyw1wfjuQVXKGd5GdTbohr+TUDSapUIIao60ck0uq+bMEKzxhEoWJ3WH4B7d2R2KH57zAX61IIJZAAAA',
  });
  const legacyV2Descriptor = JSON.stringify({
    version: 2,
    storage: 'inline',
    encoding: 'gzip',
    sha256: '00'.repeat(32),
    payload: 'H4sIAAAAAAAAE0XKOwrAMAwE0btsrRPoMsHEizHEHyw1wfjuQVXKGd5GdTbohr+TUDSapUIIao60ck0uq+bMEKzxhEoWJ3WH4B7d2R2KH57zAX61IIJZAAAA',
  });
  await expect(parseStoredOpenAIResponsesPayload('msg_legacy_v1', legacyV1Descriptor, null)).resolves.toBeNull();
  await expect(parseStoredOpenAIResponsesPayload('msg_legacy_v2', legacyV2Descriptor, null)).resolves.toBeNull();
});

test('spills large canonical base64 data URLs, raw base64, and well-formed UTF-8 into lazy blobs while keeping excluded keys and lone surrogates inline', async () => {
  const files = new MemoryFileStore();
  initFileStore(files);
  const getSpy = vi.spyOn(files, 'get');

  const img1 = `data:image/png;base64,${makeLargeBase64(30 * 1024, 1)}`;
  const img2 = `data:image/jpeg;base64,${makeLargeBase64(30 * 1024, 2)}`;
  const rawB64 = makeLargeBase64(30 * 1024, 3);
  const largeUtf8 = `Start "quote" \\ \u0000\u0007\b\t\n\u000b\f\r\u001f中文😀${'hello-utf8-text\n'.repeat(3_000)}`;
  const largeArguments = JSON.stringify({ patch: 'p'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024) });
  const largeEncrypted = 'e'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024);
  const largeLoneSurrogate = `\ud800${'z'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}`;

  const original = {
    item: {
      type: 'message',
      id: 'msg_multi_blob',
      role: 'user',
      arguments: largeArguments,
      encrypted_content: largeEncrypted,
      fingerprint: largeEncrypted,
      loneSurrogate: largeLoneSurrogate,
      literalSentinel: { $flowayLazyText: 'not-a-lazy-text' },
      content: [
        { type: 'input_image', image_url: img1 },
        { type: 'input_image', image_url: img2 },
        { type: 'input_file', file_data: rawB64 },
        { type: 'input_text', text: largeUtf8 },
      ],
    },
  };

  const prepared = await prepareStoredOpenAIResponsesPayload('msg_multi_blob', 'key-a', original, SPILL_HASHER, files);
  expect(prepared.file).toBeNull();
  expect(prepared.blobs).toHaveLength(4);
  await writePreparedStoredOpenAIResponsesPayload(prepared, files);

  getSpy.mockClear();
  const parsed = await parseStoredOpenAIResponsesPayload('msg_multi_blob', prepared.payloadJson, null, files);
  expect(getSpy).toHaveBeenCalledTimes(0);
  expect(parsed).not.toBeNull();

  const item = parsed!.item as {
    arguments: unknown;
    encrypted_content: unknown;
    fingerprint: unknown;
    loneSurrogate: unknown;
    literalSentinel: unknown;
    content: Array<Record<string, unknown>>;
  };
  expect(typeof item.arguments).toBe('string');
  expect(item.arguments).toBe(largeArguments);
  expect(typeof item.encrypted_content).toBe('string');
  expect(typeof item.fingerprint).toBe('string');
  expect(typeof item.loneSurrogate).toBe('string');
  expect(item.loneSurrogate).toBe(largeLoneSurrogate);
  expect(item.literalSentinel).toEqual({ $flowayLazyText: 'not-a-lazy-text' });

  expect(isLazyText(item.content[0]!.image_url)).toBe(true);
  expect((item.content[0]!.image_url as LazyText).chunks[0]).toEqual({ kind: 'inline', text: 'data:image/png;base64,' });
  expect((item.content[0]!.image_url as LazyText).chunks[1]?.kind).toBe('blob');
  expect(isLazyText(item.content[1]!.image_url)).toBe(true);
  expect(isLazyText(item.content[2]!.file_data)).toBe(true);
  expect(isLazyText(item.content[3]!.text)).toBe(true);
  const utf8Chunk = (item.content[3]!.text as LazyText).chunks[0];
  expect(utf8Chunk?.kind).toBe('blob');
  if (utf8Chunk?.kind === 'blob') {
    expect(utf8Chunk.blob.jsonEscapedByteLength).toBe(
      new TextEncoder().encode(JSON.stringify(largeUtf8).slice(1, -1)).byteLength,
    );
    expect(utf8Chunk.blob.textByteLength).toBe(new TextEncoder().encode(largeUtf8).byteLength);
    expect(utf8Chunk.blob.textHash).toBe(SPILL_HASHER.digestBytes(new TextEncoder().encode(largeUtf8)));
  }

  const loaded = await unspillAllLazyText(parsed!, files);
  expect(loaded).toEqual(original);
  expect(getSpy).toHaveBeenCalledTimes(4);

  // Re-staging a LazyText payload allocates fresh owned blob keys for the new item.
  const restaged = await prepareStoredOpenAIResponsesPayload('msg_copied', 'key-a', parsed!, SPILL_HASHER, files);
  expect(restaged.blobs).toHaveLength(4);
  for (let i = 0; i < 4; i++) {
    expect(restaged.blobs[i]!.fileKey).not.toBe(prepared.blobs[i]!.fileKey);
  }
  await writePreparedStoredOpenAIResponsesPayload(restaged, files);
  const parsedCopy = await parseStoredOpenAIResponsesPayload('msg_copied', restaged.payloadJson, null, files);
  expect(await unspillAllLazyText(parsedCopy!, files)).toEqual(original);

  // Re-staging rejects corrupt ExternalBlobRef metadata before persisting.
  if (utf8Chunk?.kind === 'blob') {
    const corruptRestage = {
      item: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: createLazyText([{
            kind: 'blob',
            blob: { ...utf8Chunk.blob, jsonEscapedByteLength: utf8Chunk.blob.textByteLength - 1 },
          }]),
        }],
      },
    };
    await expect(
      prepareStoredOpenAIResponsesPayload('msg_corrupt', 'key-a', corruptRestage, SPILL_HASHER, files),
    ).rejects.toThrow('Inconsistent utf8 blob lengths');
  }
});

test('large structural skeletons still spill to an external skeleton file with integrity checks and per-request fileStore isolation', async () => {
  const globalFiles = new MemoryFileStore();
  const requestFiles = new MemoryFileStore();
  initFileStore(globalFiles);

  const original = { item: makeLargeIncompressibleSkeleton() };
  const prepared = await prepareStoredOpenAIResponsesPayload('msg_skeleton', 'key-a', original, SPILL_HASHER, requestFiles);
  if (prepared.file === null) throw new Error('expected large skeleton to spill');
  expect(prepared.blobs).toHaveLength(0);
  expect(prepared.payloadJson).not.toContain(prepared.file.key);

  await writePreparedStoredOpenAIResponsesPayload(prepared, requestFiles);
  expect(await globalFiles.get(prepared.file.key)).toBeNull();
  expect(await requestFiles.get(prepared.file.key)).not.toBeNull();

  await expect(
    parseStoredOpenAIResponsesPayload('msg_skeleton', prepared.payloadJson, prepared.file.key, requestFiles),
  ).resolves.toEqual(original);
  await expect(
    parseStoredOpenAIResponsesPayload('msg_skeleton', prepared.payloadJson, null, requestFiles),
  ).rejects.toThrow();

  await requestFiles.put(prepared.file.key, new Uint8Array([1, 2, 3]));
  await expect(
    parseStoredOpenAIResponsesPayload('msg_skeleton', prepared.payloadJson, prepared.file.key, requestFiles),
  ).rejects.toThrow();
});

test('preserves short data URL headers and URL schemes inline when spilling large UTF-8 values', async () => {
  const files = new MemoryFileStore();
  initFileStore(files);

  const nonCanonicalBase64DataUrl = `data:image/png;base64,${makeLargeBase64(30 * 1024, 9).replace(/(.{76})/g, '$1\n')}`;
  const omittedMimeDataUrl = `data:;charset=utf-8;base64,${makeLargeBase64(30 * 1024, 10)}`;
  const plainTextDataUrl = `data:text/plain,${'hello%20world-'.repeat(3_000)}`;
  const largeHttpsUrl = `https://cdn.example.com/assets/file.png?token=${'a'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}`;

  const original = {
    item: {
      type: 'message',
      id: 'msg_url_prefixes',
      role: 'user',
      content: [
        { type: 'input_image', image_url: nonCanonicalBase64DataUrl },
        { type: 'input_file', file_data: omittedMimeDataUrl },
        { type: 'input_file', file_data: plainTextDataUrl },
        { type: 'input_image', image_url: largeHttpsUrl },
      ],
    },
  };

  const prepared = await prepareStoredOpenAIResponsesPayload('msg_url_prefixes', 'key-b', original, SPILL_HASHER, files);
  expect(prepared.blobs).toHaveLength(4);
  await writePreparedStoredOpenAIResponsesPayload(prepared, files);

  const parsed = await parseStoredOpenAIResponsesPayload('msg_url_prefixes', prepared.payloadJson, null, files);
  expect(parsed).not.toBeNull();
  const content = (parsed!.item as { content: Array<Record<string, unknown>> }).content;

  const expectInlinePrefixWithUtf8Blob = (value: unknown, expectedPrefix: string): void => {
    expect(isLazyText(value)).toBe(true);
    const lazy = value as LazyText;
    expect(lazy.chunks).toHaveLength(2);
    expect(lazy.chunks[0]).toEqual({ kind: 'inline', text: expectedPrefix });
    expect(lazy.chunks[1]?.kind).toBe('blob');
    if (lazy.chunks[1]?.kind === 'blob') {
      expect(lazy.chunks[1].blob.encoding).toBe('utf8');
    }
  };

  expectInlinePrefixWithUtf8Blob(content[0]!.image_url, 'data:image/png;base64,');
  expectInlinePrefixWithUtf8Blob(content[1]!.file_data, 'data:;charset=utf-8;base64,');
  expectInlinePrefixWithUtf8Blob(content[2]!.file_data, 'data:text/plain,');
  expectInlinePrefixWithUtf8Blob(content[3]!.image_url, 'https://');

  expect(await unspillAllLazyText(parsed!, files)).toEqual(original);
});
