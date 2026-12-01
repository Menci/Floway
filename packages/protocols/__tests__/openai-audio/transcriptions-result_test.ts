import { expect, test } from 'vitest';

import { decodeOpenAIAudioTranscriptionsResult } from '../../src/openai-audio/index.ts';

test('OpenAI Audio Transcriptions validates JSON payloads and passes non-JSON payloads verbatim', () => {
  const validJson = new TextEncoder().encode('{"text":"hello"}');
  expect(decodeOpenAIAudioTranscriptionsResult(validJson, 'application/json; charset=utf-8')).toEqual({
    ok: true,
    value: validJson,
  });

  const malformedJson = new TextEncoder().encode('{bad');
  expect(decodeOpenAIAudioTranscriptionsResult(malformedJson, 'application/json')).toMatchObject({
    ok: false,
    error: expect.any(SyntaxError),
  });

  const plainText = new TextEncoder().encode('plain text transcript');
  expect(decodeOpenAIAudioTranscriptionsResult(plainText, 'text/plain')).toEqual({
    ok: true,
    value: plainText,
  });
});
