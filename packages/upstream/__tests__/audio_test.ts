import { test } from 'vitest';

import {
  serializeModelFieldOpenAIAudioTranscriptionBody,
  serializeModelPathOpenAIAudioTranscriptionBody,
} from '../src/audio.ts';
import { assertEquals, assertExists } from '@floway-dev/test-utils';

const parseForm = async (encoded: { readonly contentType: string; readonly body: Uint8Array }): Promise<FormData> =>
  await new Response(new Uint8Array(encoded.body), {
    headers: { 'content-type': encoded.contentType },
  }).formData();

test('serializeModelFieldOpenAIAudioTranscriptionBody preserves ordered fields and file metadata while replacing model', async () => {
  const encoded = serializeModelFieldOpenAIAudioTranscriptionBody({
    entries: [
      {
        name: 'file',
        value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1, 2, 3, 4]) },
      },
      { name: 'language', value: 'en' },
      { name: 'model', value: 'public-model' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
    ],
  }, 'upstream-model');

  const form = await parseForm(encoded);
  assertEquals([...form.keys()], ['file', 'language', 'model', 'timestamp_granularities[]', 'timestamp_granularities[]']);
  assertEquals(form.get('model'), 'upstream-model');
  assertEquals(form.getAll('timestamp_granularities[]'), ['word', 'segment']);
  const serializedFile = form.get('file');
  assertEquals(serializedFile instanceof File, true);
  assertExists(serializedFile as File);
  assertEquals((serializedFile as File).name, 'meeting.wav');
  assertEquals((serializedFile as File).type, 'audio/wav');
  assertEquals(new Uint8Array(await (serializedFile as File).arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
});

test('serializeModelPathOpenAIAudioTranscriptionBody omits model fields selected by the URL', async () => {
  const encoded = serializeModelPathOpenAIAudioTranscriptionBody({
    entries: [
      { name: 'model', value: 'public-model' },
      { name: 'file', value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
      { name: 'response_format', value: 'json' },
    ],
  });

  const form = await parseForm(encoded);
  assertEquals([...form.keys()], ['file', 'response_format']);
  assertEquals(form.get('model'), null);
});
