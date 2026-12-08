import { test } from 'vitest';

import { serializeHttpRequestBody } from '../../src/body/http.ts';
import { serializeOpenAIImagesEditsJsonPayload, serializeOpenAIImagesEditsRequest } from '../../src/body/images.ts';
import type { UploadedFile } from '../../src/body/multipart.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assert, assertEquals } from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const upload = (text: string, name: string, mediaType: string): UploadedFile => ({
  name,
  mediaType,
  bytes: textEncoder.encode(text),
});

const parseFormData = async (body: Uint8Array, contentType: string): Promise<FormData> =>
  await new Response(body.slice(), { headers: { 'content-type': contentType } }).formData();

test('serializeOpenAIImagesEditsRequest preserves reference fields and encodes mixed uploads as JSON data URLs', () => {
  const body = serializeOpenAIImagesEditsRequest({
    images: [
      { type: 'reference', reference: { image_url: 'https://example.test/image.png', detail: 'future-field' } },
      { type: 'upload', file: upload('inline', 'inline.png', 'image/png') },
    ],
    mask: { type: 'reference', reference: { file_id: 'file-mask' } },
    parameters: { prompt: 'edit', background: null },
  }, 'gpt-image');

  assertEquals(body.kind, 'json');
  const wire = serializeHttpRequestBody(body, []);
  assertEquals(getHeader(wire.headers, 'content-type'), 'application/json');
  assertEquals(JSON.parse(textDecoder.decode(wire.body!)), {
    prompt: 'edit',
    background: null,
    images: [
      { image_url: 'https://example.test/image.png', detail: 'future-field' },
      { image_url: 'data:image/png;base64,aW5saW5l' },
    ],
    mask: { file_id: 'file-mask' },
    model: 'gpt-image',
  });
});

test('serializeOpenAIImagesEditsJsonPayload is synchronous and preserves upload bytes as base64 data URLs', () => {
  const payload = serializeOpenAIImagesEditsJsonPayload({
    images: [{ type: 'upload', file: upload('abc', 'a.png', 'image/png') }],
    parameters: { prompt: 'sync' },
  }, 'gpt-image');

  assertEquals(payload, {
    prompt: 'sync',
    images: [{ image_url: 'data:image/png;base64,YWJj' }],
    model: 'gpt-image',
  });
});

test('serializeOpenAIImagesEditsRequest uses singular image for one upload and image[] for many in multipart bytes', async () => {
  const first = upload('first', 'first.png', 'image/png');
  const second = upload('second', 'second.png', 'image/png');

  const single = serializeOpenAIImagesEditsRequest({
    images: [{ type: 'upload', file: first }],
    parameters: { prompt: 'single' },
  }, 'gpt-image');
  assertEquals(single.kind, 'multipart');
  const singleWire = serializeHttpRequestBody(single, []);
  const singleContentType = getHeader(singleWire.headers, 'content-type') ?? '';
  assert(singleContentType.startsWith('multipart/form-data; boundary='));
  const singleForm = await parseFormData(singleWire.body!, singleContentType);
  const singleImage = singleForm.get('image');
  assert(singleImage instanceof File);
  assertEquals(singleImage.name, 'first.png');
  assertEquals(singleImage.type, 'image/png');
  assertEquals(new Uint8Array(await singleImage.arrayBuffer()), first.bytes);
  assertEquals(singleForm.getAll('image[]'), []);
  assertEquals(singleForm.get('model'), 'gpt-image');

  const multiple = serializeOpenAIImagesEditsRequest({
    images: [{ type: 'upload', file: first }, { type: 'upload', file: second }],
    mask: { type: 'inline', reference: { image_url: 'data:image/png;base64,bWFzaw==' } },
    parameters: { prompt: 'multiple', n: 2 },
  }, 'gpt-image');
  assertEquals(multiple.kind, 'multipart');
  const multipleWire = serializeHttpRequestBody(multiple, []);
  const multipleContentType = getHeader(multipleWire.headers, 'content-type') ?? '';
  assert(multipleContentType.startsWith('multipart/form-data; boundary='));
  const multipleForm = await parseFormData(multipleWire.body!, multipleContentType);
  const files = multipleForm.getAll('image[]');
  assertEquals(files.length, 2);
  assert(files[0] instanceof File && files[1] instanceof File);
  assertEquals(files[0].name, 'first.png');
  assertEquals(files[1].name, 'second.png');
  assertEquals(new Uint8Array(await files[0].arrayBuffer()), first.bytes);
  assertEquals(new Uint8Array(await files[1].arrayBuffer()), second.bytes);
  assertEquals(multipleForm.get('image'), null);
  assertEquals(multipleForm.get('model'), 'gpt-image');
  assertEquals(multipleForm.get('n'), '2');

  const maskFile = multipleForm.get('mask');
  assert(maskFile instanceof File);
  assertEquals(maskFile.type, 'image/png');
  assertEquals(await maskFile.text(), 'mask');
});
