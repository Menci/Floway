import { test } from 'vitest';

import { openaiAudioTranscriptionUsageMeasurement } from '../../../../../src/pipelines/audio/openai-audio-transcriptions/lib/usage.ts';
import { parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

test('audio transcription usage preserves duration seconds as a base-unit metric', () => {
  assertEquals(openaiAudioTranscriptionUsageMeasurement({
    usage: { type: 'duration', seconds: 91 },
    duration: 91.8,
  }), {
    quantities: { input_audio_seconds: '91' },
  });
});

test('audio transcription usage reads Whisper verbose JSON duration including raw JSON numbers', () => {
  assertEquals(openaiAudioTranscriptionUsageMeasurement({
    task: 'transcribe',
    duration: 91.8,
    text: 'hello',
  }), {
    quantities: { input_audio_seconds: '91.8' },
  });

  assertEquals(
    openaiAudioTranscriptionUsageMeasurement(parseJSONWithRawNumbers('{"task":"transcribe","duration":12.0,"text":"hi"}')),
    {
      quantities: { input_audio_seconds: '12' },
    },
  );
});

test('audio transcription usage accepts partial details and leaves unclassified input general', () => {
  for (const [input_token_details, quantities] of [
    [{ text_tokens: 4 }, { input_tokens: '14', output_tokens: '45' }],
    [{ audio_tokens: 10 }, { input_tokens: '4', input_audio_tokens: '10', output_tokens: '45' }],
  ] as const) {
    assertEquals(openaiAudioTranscriptionUsageMeasurement({
      usage: { type: 'tokens', input_tokens: 14, input_token_details, output_tokens: 45, total_tokens: 59 },
    }).quantities, quantities);
  }
  assertEquals(
    openaiAudioTranscriptionUsageMeasurement(parseJSONWithRawNumbers(
      '{"usage":{"type":"tokens","input_tokens":14.0,"input_token_details":{"text_tokens":4.0,"audio_tokens":10.0},"output_tokens":45.0,"total_tokens":59.0}}',
    )).quantities,
    { input_tokens: '4', input_audio_tokens: '10', output_tokens: '45' },
  );
});

test('audio transcription usage rejects malformed declared metrics', () => {
  for (const [body, message] of [
    [{ duration: '10' }, 'duration must be'],
    [{ usage: { type: 'tokens', input_tokens: 14, output_tokens: 45, total_tokens: 58 } }, 'total_tokens must equal'],
    [{ usage: { type: 'tokens', input_tokens: 14, input_token_details: { text_tokens: 6, audio_tokens: 9 }, output_tokens: 45, total_tokens: 59 } }, 'input_token_details must not exceed'],
  ] as const) {
    assertThrows(() => openaiAudioTranscriptionUsageMeasurement(body), Error, message);
  }
});
