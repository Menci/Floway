import { expect, test } from 'vitest';

import { serializeOpenAIAudioTranscriptionsBody } from '../src/audio.ts';

const decodeMultipart = async (
  serialized: Awaited<ReturnType<typeof serializeOpenAIAudioTranscriptionsBody>>,
): Promise<FormData> => {
  expect(serialized.body).toBeInstanceOf(Uint8Array);
  expect(serialized.contentType.startsWith('multipart/form-data; boundary=')).toBe(true);
  return await new Response(serialized.body, {
    headers: { 'content-type': serialized.contentType },
  }).formData();
};

test('serializeOpenAIAudioTranscriptionsBody preserves ordered fields and file metadata while replacing model', async () => {
  const serialized = await serializeOpenAIAudioTranscriptionsBody({
    entries: [
      { name: 'file', value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1, 2, 3, 4]) } },
      { name: 'language', value: 'en' },
      { name: 'model', value: 'public-model' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
    ],
  }, { type: 'replace', value: 'upstream-model' });

  const form = await decodeMultipart(serialized);
  expect([...form.keys()]).toEqual(['file', 'language', 'model', 'timestamp_granularities[]', 'timestamp_granularities[]']);
  expect(form.get('model')).toBe('upstream-model');
  expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
  const serializedFile = form.get('file');
  expect(serializedFile).toBeInstanceOf(File);
  if (!(serializedFile instanceof File)) throw new Error('Expected a File entry');
  expect(serializedFile.name).toBe('meeting.wav');
  expect(serializedFile.type).toBe('audio/wav');
  expect(new Uint8Array(await serializedFile.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
});

test('serializeOpenAIAudioTranscriptionsBody omits model fields selected by the URL', async () => {
  const serialized = await serializeOpenAIAudioTranscriptionsBody({
    entries: [
      { name: 'model', value: 'public-model' },
      { name: 'file', value: { name: 'meeting.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
      { name: 'response_format', value: 'json' },
    ],
  }, { type: 'omit' });

  const form = await decodeMultipart(serialized);
  expect([...form.keys()]).toEqual(['file', 'response_format']);
  expect(form.get('model')).toBeNull();
});
