import { test } from 'vitest';

import { serializeOpenAIImagesEditsBody } from '../src/images.ts';
import { jsonInteger } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();

const parseJsonBody = (encoded: ReturnType<typeof serializeOpenAIImagesEditsBody>): unknown => {
  assertEquals(encoded.contentType, 'application/json');
  return JSON.parse(new TextDecoder().decode(encoded.body));
};

const parseMultipartForm = async (encoded: ReturnType<typeof serializeOpenAIImagesEditsBody>): Promise<FormData> => {
  assertEquals(encoded.contentType.startsWith('multipart/form-data; boundary='), true);
  return await new Response(new Uint8Array(encoded.body), {
    headers: { 'content-type': encoded.contentType },
  }).formData();
};

test('serializeOpenAIImagesEditsBody preserves reference fields and encodes mixed uploads from their bytes as JSON', () => {
  const serialized = serializeOpenAIImagesEditsBody({
    images: [
      { type: 'reference', reference: { image_url: 'https://example.test/image.png', detail: 'future-field' } },
      { type: 'upload', file: { name: 'inline.png', mediaType: 'image/png', bytes: textEncoder.encode('inline') } },
    ],
    mask: { type: 'reference', reference: { file_id: 'file-mask' } },
    parameters: { prompt: 'edit', background: null },
  }, 'gpt-image');
  const body = parseJsonBody(serialized);
  assertEquals(body, {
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

test('serializeOpenAIImagesEditsBody uses the singular field for one upload and the array field for many, preserving JSON.rawJSON scalars', async () => {
  const first = { name: 'first.png', mediaType: 'image/png', bytes: textEncoder.encode('first') };
  const second = { name: 'second.png', mediaType: 'image/png', bytes: textEncoder.encode('second') };
  const single = serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: first }],
    parameters: { prompt: 'single', seed: jsonInteger(9007199254740993n) },
  }, 'gpt-image');
  const singleForm = await parseMultipartForm(single);
  const singleImage = singleForm.get('image') as File;
  assertEquals(singleImage.name, 'first.png');
  assertEquals(await singleImage.text(), 'first');
  assertEquals(singleForm.getAll('image[]'), []);
  assertEquals(singleForm.get('seed'), '9007199254740993');

  const multiple = serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: first }, { type: 'upload', file: second }],
    parameters: { prompt: 'multiple' },
  }, 'gpt-image');
  const multipleForm = await parseMultipartForm(multiple);
  const files = multipleForm.getAll('image[]') as File[];
  assertEquals(files.map(file => file.name), ['first.png', 'second.png']);
  assertEquals(await Promise.all(files.map(file => file.text())), ['first', 'second']);
  assertEquals(multipleForm.get('image'), null);
  assertEquals(multipleForm.get('model'), 'gpt-image');
});
