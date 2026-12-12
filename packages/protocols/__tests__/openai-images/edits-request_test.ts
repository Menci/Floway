import { expect, test } from 'vitest';

import type { UploadedFile } from '../../src/common/request-body.ts';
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
