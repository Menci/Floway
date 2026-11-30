import { expect, test } from 'vitest';

import { decodeOpenAIAudioTranscriptionsStream } from '../../src/openai-audio/index.ts';
import { sseByteStream, sseFrame } from '../common/test-utils.ts';

test('OpenAI Audio Transcriptions preserves wire event names and recognizes transcript completion', async () => {
  const delta = { type: 'transcript.text.delta', delta: 'hello' };
  const done = { type: 'transcript.text.done', text: 'hello', usage: { type: 'duration', seconds: 1 } };
  const body = sseByteStream(sseFrame(JSON.stringify(delta)), sseFrame(JSON.stringify(done), 'transcript.text.done'));
  expect(await Array.fromAsync(decodeOpenAIAudioTranscriptionsStream(body))).toEqual([
    { ok: true, value: { data: delta } },
    { ok: true, value: { data: done, eventName: 'transcript.text.done' } },
  ]);
});

test('OpenAI Audio Transcriptions requires a complete transcript', async () => {
  const body = sseByteStream(sseFrame('{"type":"transcript.text.delta","delta":"hello"}'), sseFrame('[DONE]'));
  const decoded = await Array.fromAsync(decodeOpenAIAudioTranscriptionsStream(body));
  expect(decoded.at(-1)).toMatchObject({
    ok: false,
    error: { kind: 'protocol', cause: { message: expect.stringContaining('transcript.text.done') } },
  });
});

test('OpenAI Audio Transcriptions returns a terminal error on malformed wire JSON without yielding further items', async () => {
  const body = sseByteStream(sseFrame('not json', 'transcript.text.delta'), sseFrame('{"type":"transcript.text.done","text":"hi"}'));
  expect(await Array.fromAsync(decodeOpenAIAudioTranscriptionsStream(body))).toMatchObject([
    { ok: false, error: { kind: 'protocol', eventName: 'transcript.text.delta', cause: { cause: expect.any(SyntaxError) } } },
  ]);
});

test.each([
  { label: 'missing type', event: { delta: 'hello' }, cause: undefined },
  { label: 'empty type', event: { type: '' }, cause: '' },
  { label: 'non-string type', event: { type: 42 }, cause: 42 },
])('OpenAI Audio Transcriptions rejects an event with $label before yielding further items', async ({ event, cause }) => {
  const body = sseByteStream(
    sseFrame(JSON.stringify(event), 'transcript.text.delta'),
    sseFrame('{"type":"transcript.text.done","text":"hello"}'),
  );
  expect(await Array.fromAsync(decodeOpenAIAudioTranscriptionsStream(body))).toMatchObject([
    {
      ok: false,
      error: {
        kind: 'protocol',
        event,
        eventName: 'transcript.text.delta',
        cause: { cause, message: expect.stringContaining('event type') },
      },
    },
  ]);
});
