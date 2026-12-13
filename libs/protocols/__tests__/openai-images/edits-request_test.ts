import { expect, test } from 'vitest';

import {
  createLazyText,
  encodeBase64,
  encodeHex,
  isLazyText,
  type ExternalBlobRef,
  type LazyText,
  type UploadedFile,
} from '../../src/common/index.ts';
import {
  serializeOpenAIImagesEditsJsonPayload,
  serializeOpenAIImagesEditsRequest,
} from '../../src/openai-images/edits-request.ts';

const textEncoder = new TextEncoder();

const upload = (text: string, name: string, mediaType: string): UploadedFile => ({
  name,
  mediaType,
  bytes: textEncoder.encode(text),
});

test('serializeOpenAIImagesEditsRequest preserves reference fields and encodes mixed uploads as JSON data URLs', () => {
  const body = serializeOpenAIImagesEditsRequest({
    images: [
      { type: 'reference', reference: { image_url: 'https://example.test/image.png', detail: 'future-field' } },
      { type: 'upload', file: upload('inline', 'inline.png', 'image/png') },
    ],
    mask: { type: 'reference', reference: { file_id: 'file-mask' } },
    parameters: { prompt: 'edit', background: null },
  }, 'gpt-image');

  expect(body).toEqual({
    kind: 'json',
    value: {
      prompt: 'edit',
      background: null,
      images: [
        { image_url: 'https://example.test/image.png', detail: 'future-field' },
        { image_url: 'data:image/png;base64,aW5saW5l' },
      ],
      mask: { file_id: 'file-mask' },
      model: 'gpt-image',
    },
  });
});

test('serializeOpenAIImagesEditsJsonPayload is synchronous and preserves upload bytes as base64 data URLs', () => {
  const payload = serializeOpenAIImagesEditsJsonPayload({
    images: [{ type: 'upload', file: upload('abc', 'a.png', 'image/png') }],
    parameters: { prompt: 'sync' },
  }, 'gpt-image');

  expect(payload).toEqual({
    prompt: 'sync',
    images: [{ image_url: 'data:image/png;base64,YWJj' }],
    model: 'gpt-image',
  });
});

test('serializeOpenAIImagesEditsRequest uses singular image for one upload and image[] for many in multipart parts', () => {
  const first = upload('first', 'first.png', 'image/png');
  const second = upload('second', 'second.png', 'image/png');

  const single = serializeOpenAIImagesEditsRequest({
    images: [{ type: 'upload', file: first }],
    parameters: { prompt: 'single' },
  }, 'gpt-image');
  expect(single).toEqual({
    kind: 'multipart',
    parts: [
      { name: 'prompt', value: 'single' },
      { name: 'image', value: first },
      { name: 'model', value: 'gpt-image' },
    ],
  });

  const multiple = serializeOpenAIImagesEditsRequest({
    images: [{ type: 'upload', file: first }, { type: 'upload', file: second }],
    mask: { type: 'inline', reference: { image_url: 'data:image/png;base64,bWFzaw==' } },
    parameters: { prompt: 'multiple', n: 2 },
  }, 'gpt-image');
  expect(multiple).toEqual({
    kind: 'multipart',
    parts: [
      { name: 'prompt', value: 'multiple' },
      { name: 'n', value: '2' },
      { name: 'image[]', value: first },
      { name: 'image[]', value: second },
      { name: 'mask', value: { name: 'image-2', mediaType: 'image/png', bytes: textEncoder.encode('mask') } },
      { name: 'model', value: 'gpt-image' },
    ],
  });
});

test('serializeOpenAIImagesEditsRequest and JsonPayload preserve lazy base64 blobs without materializing', async () => {
  const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33]);
  const b64 = encodeBase64(raw);
  const sha256 = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
  const binaryBlob: ExternalBlobRef = {
    fileKey: 'blobs/img-lazy.bin',
    encoding: 'base64-binary',
    rawByteLength: raw.byteLength,
    textByteLength: b64.length,
    jsonEscapedByteLength: b64.length,
    sha256,
    jsonEscapedPolyHash: { hash: 11n, byteLength: b64.length },
  };
  const lazyB64 = createLazyText([{ kind: 'blob', blob: binaryBlob }]) as LazyText;
  const lazyFile: UploadedFile = {
    name: 'image_0.png',
    mediaType: 'image/png',
    lazyBase64: lazyB64,
    byteLength: raw.byteLength,
  };

  // Multipart keeps lazy UploadedFile directly and converts lazy inline data URLs in O(1).
  const lazyDataUrl = createLazyText([
    { kind: 'inline', text: 'data:image/webp;base64,' },
    { kind: 'blob', blob: binaryBlob },
  ]) as LazyText;
  const multipart = serializeOpenAIImagesEditsRequest({
    images: [
      { type: 'upload', file: lazyFile },
      { type: 'inline', reference: { image_url: lazyDataUrl } },
    ],
    mask: { type: 'upload', file: { ...lazyFile, name: 'mask.png' } },
    parameters: { prompt: 'lazy-multipart' },
  }, 'gpt-image');
  expect(multipart).toEqual({
    kind: 'multipart',
    parts: [
      { name: 'prompt', value: 'lazy-multipart' },
      { name: 'image[]', value: lazyFile },
      {
        name: 'image[]',
        value: {
          name: 'image-1',
          mediaType: 'image/webp',
          lazyBase64: lazyB64,
          byteLength: raw.byteLength,
        },
      },
      { name: 'mask', value: { ...lazyFile, name: 'mask.png' } },
      { name: 'model', value: 'gpt-image' },
    ],
  });

  // ChatGPT JSON payload preserves LazyText ropes for lazy uploads without materializing.
  const jsonPayload = serializeOpenAIImagesEditsJsonPayload({
    images: [{ type: 'upload', file: lazyFile }],
    mask: { type: 'upload', file: { ...lazyFile, name: 'mask.png' } },
    parameters: { prompt: 'lazy-json' },
  }, 'gpt-image');
  const images = jsonPayload.images as Array<{ image_url: unknown }>;
  expect(isLazyText(images[0]!.image_url)).toBe(true);
  expect((images[0]!.image_url as LazyText).chunks).toEqual([
    { kind: 'inline', text: 'data:image/png;base64,' },
    { kind: 'blob', blob: binaryBlob },
  ]);
  const maskObj = jsonPayload.mask as { image_url: unknown };
  expect(isLazyText(maskObj.image_url)).toBe(true);

  // Non-canonical lazy inline data URLs (inline whitespace, utf8 tail, or interior utf8 blob)
  // fall back to JSON verbatim instead of producing a broken LazyUploadedFile.
  const utf8Bytes = textEncoder.encode(b64);
  const utf8Blob: ExternalBlobRef = {
    fileKey: 'blobs/img-utf8.txt',
    encoding: 'utf8',
    rawByteLength: utf8Bytes.byteLength,
    textByteLength: utf8Bytes.byteLength,
    jsonEscapedByteLength: utf8Bytes.byteLength,
    sha256: encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes))),
    jsonEscapedPolyHash: { hash: 13n, byteLength: utf8Bytes.byteLength },
  };
  const fallbackCases: LazyText[] = [
    createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob: utf8Blob },
    ]) as LazyText,
    createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,AA A' },
      { kind: 'blob', blob: binaryBlob },
    ]) as LazyText,
    createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob: utf8Blob },
      { kind: 'inline', text: 'AA==' },
    ]) as LazyText,
  ];
  for (const imageUrl of fallbackCases) {
    const fallbackJson = serializeOpenAIImagesEditsRequest({
      images: [{ type: 'inline', reference: { image_url: imageUrl } }],
      parameters: { prompt: 'fallback' },
    }, 'gpt-image');
    expect(fallbackJson.kind).toBe('json');
    if (fallbackJson.kind === 'json') {
      const val = fallbackJson.value as { images: Array<{ image_url: unknown }> };
      expect(val.images[0]!.image_url).toBe(imageUrl);
    }
  }
});
