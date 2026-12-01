import { expect, test, vi } from 'vitest';

import { decodeOpenAIAudioTranscriptionsResult } from '../../src/openai-audio/transcriptions-result.ts';

const encoder = new TextEncoder();

test('decodeOpenAIAudioTranscriptionsResult validates JSON media types and passes non-JSON text formats through', () => {
  const jsonBytes = encoder.encode('{"text":"hello"}');
  expect(decodeOpenAIAudioTranscriptionsResult(jsonBytes, 'application/json; charset=utf-8')).toEqual({
    ok: true,
    value: jsonBytes,
  });

  const srtBytes = encoder.encode('1\n00:00:00,000 --> 00:00:01,000\nhello\n');
  expect(decodeOpenAIAudioTranscriptionsResult(srtBytes, 'text/plain')).toEqual({
    ok: true,
    value: srtBytes,
  });
});

test('decodeOpenAIAudioTranscriptionsResult turns any JSON.parse throw on untrusted bytes into Err', () => {
  const invalid = decodeOpenAIAudioTranscriptionsResult(encoder.encode('{bad'), 'application/json');
  expect(invalid.ok).toBe(false);

  const customError = new RangeError('parser limit exceeded');
  const spy = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw customError;
  });
  try {
    expect(decodeOpenAIAudioTranscriptionsResult(encoder.encode('{}'), 'application/json')).toEqual({
      ok: false,
      error: customError,
    });
  } finally {
    spy.mockRestore();
  }
});
