import { expect, test } from 'vitest';

import { serializeOpenAIImagesEditsBody, serializeOpenAIImagesEditsJsonPayload } from '../src/images.ts';

const parseMultipart = async (
  serialized: Awaited<ReturnType<typeof serializeOpenAIImagesEditsBody>>,
): Promise<FormData> => {
  expect(serialized.body).toBeInstanceOf(Uint8Array);
  expect(serialized.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  return await new Response(serialized.body, {
    headers: { 'content-type': serialized.contentType },
  }).formData();
};

test('serializeOpenAIImagesEditsJsonPayload and JSON body preserve reference fields and encode uploads as data URLs', async () => {
  const request = {
    images: [
      { type: 'reference' as const, reference: { image_url: 'https://example.test/image.png', detail: 'future-field' } },
      { type: 'upload' as const, file: { name: 'inline.png', mediaType: 'image/png', bytes: new TextEncoder().encode('inline') } },
    ],
    mask: { type: 'reference' as const, reference: { file_id: 'file-mask' } },
    parameters: { prompt: 'edit', background: null },
  };
  const expected = {
    prompt: 'edit',
    background: null,
    images: [
      { image_url: 'https://example.test/image.png', detail: 'future-field' },
      { image_url: 'data:image/png;base64,aW5saW5l' },
    ],
    mask: { file_id: 'file-mask' },
    model: 'gpt-image',
  };

  expect(serializeOpenAIImagesEditsJsonPayload(request, 'gpt-image')).toEqual(expected);

  const serialized = await serializeOpenAIImagesEditsBody(request, 'gpt-image');
  expect(serialized.contentType).toBe('application/json');
  expect(serialized.body).toBeInstanceOf(Uint8Array);
  expect(JSON.parse(new TextDecoder().decode(serialized.body))).toEqual(expected);
});

test('serializeOpenAIImagesEditsBody uses the singular field for one upload and the array field for many', async () => {
  const first = { name: 'first.png', mediaType: 'image/png', bytes: new TextEncoder().encode('first') };
  const second = { name: 'second.png', mediaType: 'image/png', bytes: new TextEncoder().encode('second') };
  const mask = { name: 'mask.png', mediaType: 'image/png', bytes: new TextEncoder().encode('mask') };

  const single = await parseMultipart(await serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: first }],
    parameters: { prompt: 'single' },
  }, 'gpt-image'));
  const singleImage = single.get('image');
  expect(singleImage).toBeInstanceOf(File);
  if (!(singleImage instanceof File)) throw new Error('Expected a File for image');
  expect(singleImage.name).toBe('first.png');
  expect(singleImage.type).toBe('image/png');
  expect(await singleImage.text()).toBe('first');
  expect(single.getAll('image[]')).toEqual([]);
  expect(single.get('model')).toBe('gpt-image');

  const multiple = await parseMultipart(await serializeOpenAIImagesEditsBody({
    images: [{ type: 'upload', file: first }, { type: 'upload', file: second }],
    mask: { type: 'upload', file: mask },
    parameters: { prompt: 'multiple', n: 2 },
  }, 'gpt-image'));
  const uploadedImages = multiple.getAll('image[]');
  expect(uploadedImages).toHaveLength(2);
  expect(await Promise.all(uploadedImages.map(async entry => {
    if (!(entry instanceof File)) throw new Error('Expected File entries');
    return { name: entry.name, type: entry.type, text: await entry.text() };
  }))).toEqual([
    { name: 'first.png', type: 'image/png', text: 'first' },
    { name: 'second.png', type: 'image/png', text: 'second' },
  ]);
  const uploadedMask = multiple.get('mask');
  expect(uploadedMask).toBeInstanceOf(File);
  if (!(uploadedMask instanceof File)) throw new Error('Expected File for mask');
  expect(await uploadedMask.text()).toBe('mask');
  expect(multiple.get('image')).toBeNull();
  expect(multiple.get('n')).toBe('2');
  expect(multiple.get('model')).toBe('gpt-image');
});
