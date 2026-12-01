import { expect, test } from 'vitest';

import { decodeOpenAICompletionsStream } from '../../src/openai-completions/index.ts';
import { sseByteStream, sseFrame } from '../common/test-utils.ts';
import type { Result } from '@floway-dev/pipeline';

test('OpenAI Completions completes on [DONE] and requires it before EOF', async () => {
  const chunk = { id: 'cmpl_1', object: 'text_completion', created: 1, model: 'm', choices: [{ index: 0, text: 'hi', finish_reason: 'stop' }] };
  expect(await Array.fromAsync(decodeOpenAICompletionsStream(sseByteStream(sseFrame(JSON.stringify(chunk)), sseFrame('[DONE]'))))).toEqual([
    { ok: true, value: chunk },
  ]);

  expect(await Array.fromAsync(decodeOpenAICompletionsStream(sseByteStream(sseFrame(JSON.stringify(chunk)))))).toMatchObject([
    { ok: true, value: chunk },
    { ok: false, error: { kind: 'protocol', cause: { message: expect.stringContaining('[DONE]') } } },
  ]);
});

test('OpenAI Completions stops immediately on malformed JSON and propagates transport errors after [DONE]', async () => {
  const bad = sseByteStream(sseFrame('{not json'), sseFrame('[DONE]'));
  expect(await Array.fromAsync(decodeOpenAICompletionsStream(bad))).toMatchObject([
    { ok: false, error: { kind: 'protocol', cause: { cause: expect.any(SyntaxError) } } },
  ]);

  const failure = { kind: 'transport', cause: new Error('closed') };
  const lateFailure = async function* (): AsyncGenerator<Result<Uint8Array, typeof failure>> {
    yield* sseByteStream(sseFrame('[DONE]'));
    yield { ok: false, error: failure };
  };
  expect(await Array.fromAsync(decodeOpenAICompletionsStream(lateFailure()))).toEqual([{ ok: false, error: failure }]);
});

test.each([
  { field: 'choices', event: { choices: 42 } },
  { field: 'choices[0]', event: { choices: [null] } },
  { field: 'choices[0]', event: { choices: [42] } },
])('OpenAI Completions rejects malformed $field before yielding a typed chunk', async ({ field, event }) => {
  const body = sseByteStream(sseFrame(JSON.stringify(event), 'text_completion'), sseFrame('[DONE]'));
  expect(await Array.fromAsync(decodeOpenAICompletionsStream(body))).toMatchObject([
    {
      ok: false,
      error: {
        kind: 'protocol',
        event,
        eventName: 'text_completion',
        cause: { message: expect.stringContaining(field) },
      },
    },
  ]);
});

test('OpenAI Completions accepts empty choices on a usage chunk', async () => {
  const usageChunk = { id: 'cmpl_1', object: 'text_completion', created: 1, model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  expect(await Array.fromAsync(decodeOpenAICompletionsStream(sseByteStream(sseFrame(JSON.stringify(usageChunk)), sseFrame('[DONE]'))))).toEqual([
    { ok: true, value: usageChunk },
  ]);
});
