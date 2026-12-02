import { expect, test } from 'vitest';

import { decodeOpenAICompletionsStream } from '../../src/openai-completions/stream.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
} from '../common/test-utils.ts';

const completionChunk = {
  id: 'cmpl_1',
  object: 'text_completion',
  created: 1,
  model: 'gpt-test',
  choices: [{ index: 0, text: 'hello', finish_reason: 'stop' }],
};

test('decodeOpenAICompletionsStream completes immediately on [DONE] without pulling transport EOF or post-completion errors', async () => {
  const payload = encodeSseFrames(
    sseFrame(JSON.stringify(completionChunk)),
    sseFrame('[DONE]'),
  );

  const hanging = hangingAfterByteStream(payload);
  expect(await collect(decodeOpenAICompletionsStream(hanging.stream))).toEqual([
    { ok: true, value: completionChunk },
  ]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeOpenAICompletionsStream(rst.stream))).toEqual([
    { ok: true, value: completionChunk },
  ]);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeOpenAICompletionsStream yields terminal Err on EOF without [DONE]', async () => {
  const items = await collect(decodeOpenAICompletionsStream(sseByteStream(
    sseFrame(JSON.stringify(completionChunk)),
  )));
  expect(items).toHaveLength(2);
  expect(items[0]).toEqual({ ok: true, value: completionChunk });
  const err = items[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect((err.error.cause as Error).message).toBe('OpenAI Completions stream ended without a [DONE] sentinel.');
  }
});

test('decodeOpenAICompletionsStream yields wire errors, invalid choices, and transport Err cleanly', async () => {
  const wireError = { error: { type: 'server_error', code: 'overloaded', message: 'busy' } };
  const errItems = await collect(decodeOpenAICompletionsStream(sseByteStream(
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

  const badChoices = await collect(decodeOpenAICompletionsStream(sseByteStream(
    sseFrame(JSON.stringify({ id: 'cmpl_bad', choices: [42] })),
  )));
  expect(badChoices).toHaveLength(1);
  expect(badChoices[0]?.ok).toBe(false);

  const transportError = { kind: 'transport' as const, cause: new Error('eof') };
  expect(await collect(decodeOpenAICompletionsStream(resultByteStream([
    { ok: false, error: transportError },
  ])))).toEqual([{ ok: false, error: transportError }]);
});

test('decodeOpenAICompletionsStream normalizes omitted and null choices on trailing usage chunks while rejecting non-array choices', async () => {
  const omittedChoices = {
    id: 'cmpl_usage_1',
    object: 'text_completion',
    created: 1,
    model: 'gpt-test',
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const nullChoices = {
    id: 'cmpl_usage_2',
    object: 'text_completion',
    created: 1,
    model: 'gpt-test',
    choices: null,
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const items = await collect(decodeOpenAICompletionsStream(sseByteStream(
    sseFrame(JSON.stringify(completionChunk)),
    sseFrame(JSON.stringify(omittedChoices)),
    sseFrame(JSON.stringify(nullChoices)),
    sseFrame('[DONE]'),
  )));
  expect(items).toEqual([
    { ok: true, value: completionChunk },
    { ok: true, value: { ...omittedChoices, choices: [] } },
    { ok: true, value: { ...nullChoices, choices: [] } },
  ]);

  const invalidChoices = await collect(decodeOpenAICompletionsStream(sseByteStream(
    sseFrame(JSON.stringify({ id: 'cmpl_bad', choices: 'not-array' })),
  )));
  expect(invalidChoices).toHaveLength(1);
  expect(invalidChoices[0]?.ok).toBe(false);
});
