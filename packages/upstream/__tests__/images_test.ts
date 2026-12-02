import { expect, test } from 'vitest';

import { serializeOpenAIImagesEditsBody, serializeOpenAIImagesEditsJsonPayload } from '../src/images.ts';
import { parseJSONWithRawNumbers, type MultipartFile } from '@floway-dev/protocols/common';

const parseMultipart = async (encoded: { readonly contentType: string; readonly body: Uint8Array }): Promise<FormData> =>
  await new Response(new Uint8Array(encoded.body), { headers: { 'content-type': encoded.contentType } }).formData();

const makeFile = (text: string, name: string, mediaType = 'image/png'): MultipartFile => ({
  name,
  mediaType,
  bytes: new TextEncoder().encode(text),
});

test('serializeOpenAIImagesEditsBody falls back to JSON preserving reference fields and encoding byte uploads as data URLs', () => {
  const encoded = serializeOpenAIImagesEditsBody({
    images: [
      { type: 'reference', reference: { image_url: 'https://example.test/image.png', detail: 'future-field' } },
      { type: 'upload', file: makeFile('inline', 'inline.png') },
    ],
    mask: { type: 'reference', reference: { file_id: 'file-mask' } },
    parameters: { prompt: 'edit', background: null },
  }, 'gpt-image');

  expect(encoded.contentType).toBe('application/json');
  expect(JSON.parse(new TextDecoder().decode(encoded.body))).toEqual({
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

test('serializeOpenAIImagesEditsJsonPayload encodes uploads synchronously into JSON object', () => {
  const json = serializeOpenAIImagesEditsJsonPayload({
    images: [{ type: 'upload', file: makeFile('abc', 'a.png') }],
    parameters: { prompt: 'recolor' },
  }, 'gpt-image-1');

  expect(json).toEqual({
    prompt: 'recolor',
    images: [{ image_url: 'data:image/png;base64,YWJj' }],
    model: 'gpt-image-1',
  });
});

test('serializeOpenAIImagesEditsBody encodes multipart using singular image field for one upload and image[] for many', async () => {
  const first = makeFile('first', 'first.png');
  const second = makeFile('second', 'second.png');
  const mask = makeFile('mask-bytes', 'mask.png');

  const single = serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: first }],
    mask: { type: 'upload', file: mask },
    parameters: { prompt: 'single', n: 1 },
  }, 'gpt-image');
  expect(single.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  const singleForm = await parseMultipart(single);
  expect(singleForm.get('prompt')).toBe('single');
  expect(singleForm.get('n')).toBe('1');
  expect(singleForm.get('model')).toBe('gpt-image');
  expect(singleForm.getAll('image[]')).toEqual([]);
  const singleImage = singleForm.get('image') as File;
  expect(singleImage.name).toBe('first.png');
  expect(singleImage.type).toBe('image/png');
  expect(await singleImage.text()).toBe('first');
  const parsedMask = singleForm.get('mask') as File;
  expect(parsedMask.name).toBe('mask.png');
  expect(await parsedMask.text()).toBe('mask-bytes');

  const multiple = serializeOpenAIImagesEditsBody({
    images: [
      { type: 'upload', file: first },
      { type: 'inline', reference: { image_url: 'data:image/png;base64,c2Vjb25k' } },
    ],
    parameters: { prompt: 'multiple' },
  }, 'gpt-image');
  expect(multiple.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  const multipleForm = await parseMultipart(multiple);
  expect(multipleForm.get('image')).toBeNull();
  const multiImages = multipleForm.getAll('image[]') as File[];
  expect(multiImages).toHaveLength(2);
  expect(await multiImages[0]!.text()).toBe('first');
  expect(multiImages[0]!.name).toBe('first.png');
  expect(await multiImages[1]!.text()).toBe(new TextDecoder().decode(second.bytes));
  expect(multiImages[1]!.name).toBe('image-1');
  expect(multipleForm.get('model')).toBe('gpt-image');
});

test('serializeOpenAIImagesEditsBody encodes rawJSON number parameters verbatim in multipart form fields', async () => {
  const parameters = parseJSONWithRawNumbers(
    '{"prompt":"raw numbers","temperature":0.0,"n":1.0,"seed":2048.0}',
  ) as Record<string, unknown>;
  const encoded = serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: makeFile('raw-img', 'raw.png') }],
    parameters,
  }, 'gpt-image');

  expect(encoded.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  const form = await parseMultipart(encoded);
  expect(form.get('prompt')).toBe('raw numbers');
  expect(form.get('temperature')).toBe('0.0');
  expect(form.get('n')).toBe('1.0');
  expect(form.get('seed')).toBe('2048.0');
  expect(form.get('model')).toBe('gpt-image');
});
