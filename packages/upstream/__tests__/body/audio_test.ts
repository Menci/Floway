import { test } from 'vitest';

import {
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  serializeModelPathOpenAIAudioTranscriptionRequest,
} from '../../src/body/audio.ts';
import { serializeHttpRequestBody } from '../../src/body/http.ts';
import type { UploadedFile } from '../../src/body/multipart.ts';
import { getHeader } from '@floway-dev/pipeline';
import { assert, assertEquals } from '@floway-dev/test-utils';

const parseFormData = async (body: Uint8Array, contentType: string): Promise<FormData> =>
  await new Response(body.slice(), { headers: { 'content-type': contentType } }).formData();

test('serializeModelFieldOpenAIAudioTranscriptionRequest preserves ordered fields and file bytes while replacing model', async () => {
  const file: UploadedFile = {
    name: 'meeting.wav',
    mediaType: 'audio/wav',
    bytes: new Uint8Array([1, 2, 3, 4]),
  };
  const body = serializeModelFieldOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'file', value: file },
      { name: 'language', value: 'en' },
      { name: 'model', value: 'public-model' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
    ],
  }, 'upstream-model');

  assertEquals(body.kind, 'multipart');
  const wire = serializeHttpRequestBody(body, []);
  const contentType = getHeader(wire.headers, 'content-type') ?? '';
  assert(contentType.startsWith('multipart/form-data; boundary='));
  const form = await parseFormData(wire.body!, contentType);

  assertEquals([...form.keys()], ['file', 'language', 'model', 'timestamp_granularities[]', 'timestamp_granularities[]']);
  assertEquals(form.get('model'), 'upstream-model');
  assertEquals(form.getAll('timestamp_granularities[]'), ['word', 'segment']);
  const serializedFile = form.get('file');
  assert(serializedFile instanceof File);
  assertEquals(serializedFile.name, 'meeting.wav');
  assertEquals(serializedFile.type, 'audio/wav');
  assertEquals(new Uint8Array(await serializedFile.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
});

test('serializeModelPathOpenAIAudioTranscriptionRequest omits model fields selected by the URL', async () => {
  const body = serializeModelPathOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'model', value: 'public-model' },
      { name: 'file', value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
      { name: 'response_format', value: 'json' },
    ],
  });

  assertEquals(body.kind, 'multipart');
  const wire = serializeHttpRequestBody(body, []);
  const contentType = getHeader(wire.headers, 'content-type') ?? '';
  assert(contentType.startsWith('multipart/form-data; boundary='));
  const form = await parseFormData(wire.body!, contentType);

  assertEquals([...form.keys()], ['file', 'response_format']);
  assertEquals(form.get('model'), null);
});
