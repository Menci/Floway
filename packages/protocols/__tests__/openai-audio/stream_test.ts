import { expect, test } from 'vitest';

import { decodeOpenAIAudioTranscriptionsStream } from '../../src/openai-audio/stream.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
} from '../common/test-utils.ts';

const deltaEvent = { type: 'transcript.text.delta', delta: 'hello' };
const doneEvent = { type: 'transcript.text.done', text: 'hello' };

test('decodeOpenAIAudioTranscriptionsStream completes immediately on transcript.text.done without waiting for EOF or post-completion errors', async () => {
  const payload = encodeSseFrames(
    sseFrame(JSON.stringify(deltaEvent), 'transcript.text.delta'),
    sseFrame(JSON.stringify(doneEvent), 'transcript.text.done'),
  );

  const hanging = hangingAfterByteStream(payload);
  expect(await collect(decodeOpenAIAudioTranscriptionsStream(hanging.stream))).toEqual([
    { ok: true, value: { data: deltaEvent, eventName: 'transcript.text.delta' } },
    { ok: true, value: { data: doneEvent, eventName: 'transcript.text.done' } },
  ]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeOpenAIAudioTranscriptionsStream(rst.stream))).toEqual([
    { ok: true, value: { data: deltaEvent, eventName: 'transcript.text.delta' } },
    { ok: true, value: { data: doneEvent, eventName: 'transcript.text.done' } },
  ]);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeOpenAIAudioTranscriptionsStream ignores [DONE] and requires transcript.text.done', async () => {
  const withDone = await collect(decodeOpenAIAudioTranscriptionsStream(sseByteStream(
    sseFrame(JSON.stringify(deltaEvent), 'transcript.text.delta'),
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify(doneEvent), 'transcript.text.done'),
  )));
  expect(withDone).toEqual([
    { ok: true, value: { data: deltaEvent, eventName: 'transcript.text.delta' } },
    { ok: true, value: { data: doneEvent, eventName: 'transcript.text.done' } },
  ]);

  const truncated = await collect(decodeOpenAIAudioTranscriptionsStream(sseByteStream(
    sseFrame(JSON.stringify(deltaEvent)),
    sseFrame('[DONE]'),
  )));
  expect(truncated).toHaveLength(2);
  expect(truncated[0]).toEqual({ ok: true, value: { data: deltaEvent } });
  const err = truncated[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect((err.error.cause as Error).message).toBe('OpenAI Transcriptions stream ended without a transcript.text.done event.');
  }
});

test('decodeOpenAIAudioTranscriptionsStream yields wire errors, missing types, and transport Err cleanly', async () => {
  const wireError = { type: 'error', code: 'audio_invalid', message: 'bad audio' };
  const errItems = await collect(decodeOpenAIAudioTranscriptionsStream(sseByteStream(
    sseFrame(JSON.stringify(wireError), 'error'),
  )));
  expect(errItems).toHaveLength(1);
  const first = errItems[0]!;
  expect(first.ok).toBe(false);
  if (!first.ok) {
    expect(first.error.kind).toBe('protocol');
    expect(first.error.event).toEqual(wireError);
    expect(first.error.eventName).toBe('error');
  }

  const nonStringType = await collect(decodeOpenAIAudioTranscriptionsStream(sseByteStream(
    sseFrame(JSON.stringify({ type: 123 })),
  )));
  expect(nonStringType).toHaveLength(1);
  expect(nonStringType[0]?.ok).toBe(false);

  const pingAndDone = await collect(decodeOpenAIAudioTranscriptionsStream(sseByteStream(
    sseFrame('{}', 'ping'),
    sseFrame(JSON.stringify(doneEvent), 'transcript.text.done'),
  )));
  expect(pingAndDone).toEqual([
    { ok: true, value: { data: {}, eventName: 'ping' } },
    { ok: true, value: { data: doneEvent, eventName: 'transcript.text.done' } },
  ]);

  const transportError = { kind: 'transport' as const, cause: new Error('reset') };
  expect(await collect(decodeOpenAIAudioTranscriptionsStream(resultByteStream([
    { ok: false, error: transportError },
  ])))).toEqual([{ ok: false, error: transportError }]);
});
