import { expect, test } from 'vitest';

import {
  serializeModelFieldOpenAIAudioTranscriptionBody,
  serializeModelPathOpenAIAudioTranscriptionBody,
} from '../src/audio.ts';
import { encodeMultipartFormData } from '../src/multipart.ts';
import type { MultipartFile } from '@floway-dev/protocols/common';

const parseMultipart = async (encoded: { readonly contentType: string; readonly body: Uint8Array }): Promise<FormData> =>
  await new Response(new Uint8Array(encoded.body), { headers: { 'content-type': encoded.contentType } }).formData();

test('serializeModelFieldOpenAIAudioTranscriptionBody preserves ordered fields and binary file bytes while replacing model', async () => {
  const file: MultipartFile = {
    name: 'meeting "final".wav',
    mediaType: 'audio/wav',
    bytes: new Uint8Array([0, 1, 2, 3, 255]),
  };
  const encoded = serializeModelFieldOpenAIAudioTranscriptionBody({
    entries: [
      { name: 'file', value: file },
      { name: 'language', value: 'en' },
      { name: 'model', value: 'public-model' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
    ],
  }, 'upstream-model');

  expect(encoded.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  const form = await parseMultipart(encoded);
  expect([...form.keys()]).toEqual(['file', 'language', 'model', 'timestamp_granularities[]', 'timestamp_granularities[]']);
  expect(form.get('model')).toBe('upstream-model');
  expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
  const serializedFile = form.get('file') as File;
  expect(serializedFile.type).toBe('audio/wav');
  expect(new Uint8Array(await serializedFile.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 3, 255]));
});

test('serializeModelPathOpenAIAudioTranscriptionBody omits model fields selected by the URL', async () => {
  const encoded = serializeModelPathOpenAIAudioTranscriptionBody({
    entries: [
      { name: 'model', value: 'public-model' },
      {
        name: 'file',
        value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') },
      },
      { name: 'response_format', value: 'json' },
    ],
  });

  const form = await parseMultipart(encoded);
  expect([...form.keys()]).toEqual(['file', 'response_format']);
  expect(form.get('model')).toBeNull();
  const serializedFile = form.get('file') as File;
  expect(await serializedFile.text()).toBe('audio');
});

test('encodeMultipartFormData handles empty values, empty files, default mediaType, and escapes quotes/CR/LF in names and filenames', async () => {
  const encoded = encodeMultipartFormData([
    { name: 'empty_text', value: '' },
    { name: 'empty_file', value: { name: 'empty.bin', mediaType: '', bytes: new Uint8Array(0) } },
    { name: 'field"with\r\nlines', value: 'ok' },
    {
      name: 'upload',
      value: {
        name: 'clip"a\rb\nc.wav',
        mediaType: 'audio/wav',
        bytes: new Uint8Array([42]),
      },
    },
  ]);

  const rawText = new TextDecoder().decode(encoded.body);
  expect(rawText).toContain('name="field%22with%0D%0Alines"');
  expect(rawText).toContain('name="upload"; filename="clip%22a%0Db%0Ac.wav"');

  const form = await parseMultipart(encoded);
  expect(form.get('empty_text')).toBe('');

  const emptyFile = form.get('empty_file') as File;
  expect(emptyFile.name).toBe('empty.bin');
  expect(emptyFile.type).toBe('application/octet-stream');
  expect(new Uint8Array(await emptyFile.arrayBuffer())).toEqual(new Uint8Array(0));

  expect(form.get('field"with\r\nlines')).toBe('ok');

  const escapedUpload = form.get('upload') as File;
  expect(escapedUpload.name).toBe('clip"a\rb\nc.wav');
  expect(escapedUpload.type).toBe('audio/wav');
  expect(new Uint8Array(await escapedUpload.arrayBuffer())).toEqual(new Uint8Array([42]));

  expect(() => encodeMultipartFormData([
    { name: 'blob', value: { name: 'x.bin', mediaType: 'audio/wav\r\nX-Inject: 1', bytes: new Uint8Array() } },
  ])).toThrow(TypeError);
});
