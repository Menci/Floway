import { expect, test } from 'vitest';

import { decodeOpenAIImagesStream } from '../../src/openai-images/stream.ts';
import { collect, resultByteStream, sseByteStream, sseFrame } from '../common/test-utils.ts';

test('decodeOpenAIImagesStream preserves eventName, ignores [DONE], and yields subsequent events through EOF', async () => {
  const partial = { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: 'AAAA' };
  const completed = { type: 'image_generation.completed', b64_json: 'BBBB' };

  const items = await collect(decodeOpenAIImagesStream(sseByteStream(
    sseFrame(JSON.stringify(partial), 'image_generation.partial_image'),
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify(completed), 'image_generation.completed'),
  )));

  expect(items).toEqual([
    { ok: true, value: { data: partial, eventName: 'image_generation.partial_image' } },
    { ok: true, value: { data: completed, eventName: 'image_generation.completed' } },
  ]);
});

test('decodeOpenAIImagesStream yields wire error events as terminal Err preserving code, type, and message', async () => {
  const wireError = {
    type: 'error',
    error: {
      code: 'moderation_blocked',
      type: 'image_generation_user_error',
      message: 'Your request was rejected by the safety system.',
    },
  };
  const items = await collect(decodeOpenAIImagesStream(sseByteStream(
    sseFrame(JSON.stringify(wireError), 'error'),
    sseFrame(JSON.stringify({ type: 'image_generation.completed', b64_json: 'ignored' })),
  ), 'OpenAI Images Generations'));

  expect(items).toHaveLength(1);
  const first = items[0]!;
  expect(first.ok).toBe(false);
  if (!first.ok) {
    expect(first.error.kind).toBe('protocol');
    expect(first.error.event).toEqual(wireError);
    expect(first.error.eventName).toBe('error');
    expect((first.error.cause as Error).message).toContain('OpenAI Images Generations');
    expect((first.error.cause as Error).message).toContain('Your request was rejected by the safety system.');
  }
});

test('decodeOpenAIImagesStream rejects non-string type and propagates transport Err', async () => {
  const badType = await collect(decodeOpenAIImagesStream(sseByteStream(
    sseFrame(JSON.stringify({ type: 123 })),
  )));
  expect(badType).toHaveLength(1);
  expect(badType[0]?.ok).toBe(false);

  const transportError = { kind: 'transport' as const, cause: new Error('network error') };
  expect(await collect(decodeOpenAIImagesStream(resultByteStream([
    { ok: false, error: transportError },
  ])))).toEqual([{ ok: false, error: transportError }]);
});
