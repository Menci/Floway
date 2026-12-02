import { expect, test, vi } from 'vitest';

import { decodeOpenAIChatCompletionsStream } from '../../src/openai-chat-completions/stream.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
} from '../common/test-utils.ts';

const chatChunk = (overrides: Record<string, unknown> = {}) => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-test',
  choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
  ...overrides,
});

test('decodeOpenAIChatCompletionsStream completes immediately on [DONE] without pulling transport EOF or post-completion transport errors', async () => {
  const chunk = chatChunk();
  const payload = encodeSseFrames(sseFrame(JSON.stringify(chunk)), sseFrame('[DONE]'));

  const hanging = hangingAfterByteStream(payload);
  expect(await collect(decodeOpenAIChatCompletionsStream(hanging.stream))).toEqual([
    { ok: true, value: chunk },
  ]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeOpenAIChatCompletionsStream(rst.stream))).toEqual([
    { ok: true, value: chunk },
  ]);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeOpenAIChatCompletionsStream completes cleanly on normal EOF when all expected choices finished and normalizes omitted or null choice.delta', async () => {
  const omittedAndNullDeltaChunk = {
    id: 'chatcmpl_azure',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-test',
    choices: [
      { index: 0, finish_reason: 'stop' },
      { index: 1, delta: null, finish_reason: 'stop' },
    ],
  };
  const items = await collect(decodeOpenAIChatCompletionsStream(
    sseByteStream(sseFrame(JSON.stringify(omittedAndNullDeltaChunk))),
    { expectedChoices: 2 },
  ));
  expect(items).toEqual([
    {
      ok: true,
      value: {
        ...omittedAndNullDeltaChunk,
        choices: [
          { index: 0, finish_reason: 'stop', delta: {} },
          { index: 1, finish_reason: 'stop', delta: {} },
        ],
      },
    },
  ]);
});

test('decodeOpenAIChatCompletionsStream enforces expectedChoices on EOF without [DONE] while accepting [DONE] unconditionally and omitted or null choices', async () => {
  // [DONE] with finish_reason: null succeeds even with n: 2 producing only 1 choice.
  const doneWithNullFinish = await collect(decodeOpenAIChatCompletionsStream(
    sseByteStream(
      sseFrame(JSON.stringify(chatChunk())),
      sseFrame('[DONE]'),
    ),
    { expectedChoices: 2 },
  ));
  expect(doneWithNullFinish).toEqual([{ ok: true, value: chatChunk() }]);

  // EOF without [DONE] with n: 2 when only choice 0 finished yields ProtocolDecodeError.
  const incompleteMultiChoice = await collect(decodeOpenAIChatCompletionsStream(
    sseByteStream(
      sseFrame(JSON.stringify(chatChunk({ choices: [{ index: 0, delta: { content: 'a' }, finish_reason: 'stop' }] }))),
    ),
    { expectedChoices: 2 },
  ));
  expect(incompleteMultiChoice).toHaveLength(2);
  expect(incompleteMultiChoice[0]?.ok).toBe(true);
  const incompleteErr = incompleteMultiChoice[1]!;
  expect(incompleteErr.ok).toBe(false);
  if (!incompleteErr.ok) {
    expect(incompleteErr.error.kind).toBe('protocol');
    expect((incompleteErr.error.cause as Error).message).toBe(
      'OpenAI Chat Completions stream ended before all choices finished.',
    );
  }

  // EOF without [DONE] when all expectedChoices finished succeeds.
  const allFinished = await collect(decodeOpenAIChatCompletionsStream(
    sseByteStream(
      sseFrame(JSON.stringify(chatChunk({ choices: [{ index: 0, delta: { content: 'a' }, finish_reason: 'stop' }] }))),
      sseFrame(JSON.stringify(chatChunk({ choices: [{ index: 1, delta: { content: 'b' }, finish_reason: 'length' }] }))),
    ),
    { expectedChoices: 2 },
  ));
  expect(allFinished).toHaveLength(2);
  expect(allFinished.every(item => item.ok)).toBe(true);

  // Trailing usage-only chunks with omitted choices or choices: null normalize choices to [].
  const usageOmittedChoices = {
    id: 'chatcmpl_usage_1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-test',
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
  const usageNullChoices = {
    id: 'chatcmpl_usage_2',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-test',
    choices: null,
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
  const trailingUsage = await collect(decodeOpenAIChatCompletionsStream(sseByteStream(
    sseFrame(JSON.stringify(chatChunk({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }))),
    sseFrame(JSON.stringify(usageOmittedChoices)),
    sseFrame(JSON.stringify(usageNullChoices)),
  )));
  expect(trailingUsage).toEqual([
    { ok: true, value: chatChunk({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }) },
    { ok: true, value: { ...usageOmittedChoices, choices: [] } },
    { ok: true, value: { ...usageNullChoices, choices: [] } },
  ]);
});

test('decodeOpenAIChatCompletionsStream yields wire error events as terminal Err preserving payload', async () => {
  const wireError = {
    error: {
      type: 'server_error',
      code: 'backend_down',
      message: 'upstream chat failed',
    },
  };
  const items = await collect(decodeOpenAIChatCompletionsStream(sseByteStream(
    sseFrame(JSON.stringify(wireError), 'error'),
    sseFrame(JSON.stringify(chatChunk())),
  )));

  expect(items).toHaveLength(1);
  const first = items[0]!;
  expect(first.ok).toBe(false);
  if (!first.ok) {
    expect(first.error.kind).toBe('protocol');
    expect(first.error.event).toEqual(wireError);
    expect(first.error.eventName).toBe('error');
    expect((first.error.cause as Error).message).toContain('upstream chat failed');
  }
});

test('decodeOpenAIChatCompletionsStream rejects invalid choices shape and non-SyntaxError JSON.parse throws as protocol Err', async () => {
  const invalidChoices = await collect(decodeOpenAIChatCompletionsStream(sseByteStream(
    sseFrame(JSON.stringify({ id: '1', choices: 'not-array' })),
  )));
  expect(invalidChoices).toHaveLength(1);
  expect(invalidChoices[0]?.ok).toBe(false);

  const invalidDelta = await collect(decodeOpenAIChatCompletionsStream(sseByteStream(
    sseFrame(JSON.stringify({ id: '1', choices: [{ index: 0, delta: 'bad' }] })),
  )));
  expect(invalidDelta).toHaveLength(1);
  expect(invalidDelta[0]?.ok).toBe(false);

  const parseSpy = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
    throw new RangeError('json stack overflow');
  });
  try {
    const items = await collect(decodeOpenAIChatCompletionsStream(sseByteStream(
      sseFrame('{"choices":[]}'),
    )));
    expect(items).toHaveLength(1);
    const first = items[0]!;
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.kind).toBe('protocol');
      expect((first.error.cause as Error).cause).toBeInstanceOf(RangeError);
    }
  } finally {
    parseSpy.mockRestore();
  }
});

test('decodeOpenAIChatCompletionsStream propagates transport Err before completion and rethrows unexpected iterator throws', async () => {
  const transportError = { kind: 'transport' as const, cause: new Error('reset') };
  const items = await collect(decodeOpenAIChatCompletionsStream(resultByteStream([
    { ok: true, value: encodeSseFrames(sseFrame(JSON.stringify(chatChunk()))) },
    { ok: false, error: transportError },
  ])));
  expect(items).toEqual([
    { ok: true, value: chatChunk() },
    { ok: false, error: transportError },
  ]);

  const panic = new Error('unexpected stream panic');
  const panickingStream = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(panic),
    }),
  };
  await expect(collect(decodeOpenAIChatCompletionsStream(panickingStream))).rejects.toBe(panic);
});
