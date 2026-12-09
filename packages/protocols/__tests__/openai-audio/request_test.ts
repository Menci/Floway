import { expect, test } from 'vitest';

import type { UploadedFile } from '../../src/common/request-body.ts';
import {
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  serializeModelPathOpenAIAudioTranscriptionRequest,
} from '../../src/openai-audio/request.ts';

test('serializeModelFieldOpenAIAudioTranscriptionRequest preserves ordered fields and file bytes while appending model', () => {
  const file: UploadedFile = {
    name: 'meeting.wav',
    mediaType: 'audio/wav',
    bytes: new Uint8Array([1, 2, 3, 4]),
  };
  const body = serializeModelFieldOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'file', value: file },
      { name: 'language', value: 'en' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
    ],
  }, 'upstream-model');

  expect(body).toEqual({
    kind: 'multipart',
    parts: [
      { name: 'file', value: file },
      { name: 'language', value: 'en' },
      { name: 'timestamp_granularities[]', value: 'word' },
      { name: 'timestamp_granularities[]', value: 'segment' },
      { name: 'model', value: 'upstream-model' },
    ],
  });

  const strippedBody = serializeModelFieldOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'file', value: file },
      { name: 'model', value: 'client-model' },
      { name: 'language', value: 'en' },
    ],
  }, 'upstream-model');

  expect(strippedBody).toEqual({
    kind: 'multipart',
    parts: [
      { name: 'file', value: file },
      { name: 'language', value: 'en' },
      { name: 'model', value: 'upstream-model' },
    ],
  });
});

test('serializeModelPathOpenAIAudioTranscriptionRequest omits model fields selected by the URL', () => {
  const file: UploadedFile = {
    name: 'meeting.wav',
    mediaType: 'audio/wav',
    bytes: new TextEncoder().encode('audio'),
  };
  const expected = {
    kind: 'multipart',
    parts: [
      { name: 'file', value: file },
      { name: 'response_format', value: 'json' },
    ],
  };

  expect(serializeModelPathOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'file', value: file },
      { name: 'response_format', value: 'json' },
    ],
  })).toEqual(expected);

  expect(serializeModelPathOpenAIAudioTranscriptionRequest({
    entries: [
      { name: 'model', value: 'public-model' },
      { name: 'file', value: file },
      { name: 'response_format', value: 'json' },
    ],
  })).toEqual(expected);
});
