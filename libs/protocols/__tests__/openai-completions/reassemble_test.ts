import { test } from 'vitest';

import type { OpenAICompletionsStreamEvent } from '../../src/openai-completions/index.ts';
import { reassembleOpenAICompletionsEvents } from '../../src/openai-completions/reassemble.ts';
import { rawJsonNumber } from '@floway-dev/json-shared';
import { assertEquals } from '@floway-dev/test-utils';

const chunk = (text: string, finish_reason: string | null = null, extra: Partial<OpenAICompletionsStreamEvent> = {}): OpenAICompletionsStreamEvent => ({
  id: 'cmpl_test',
  object: 'text_completion',
  created: 123,
  model: 'text-davinci-003',
  choices: [{ index: 0, text, finish_reason }],
  ...extra,
});

const usageChunk: OpenAICompletionsStreamEvent = {
  id: 'cmpl_test',
  object: 'text_completion',
  created: 123,
  model: 'text-davinci-003',
  choices: [],
  usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
};

const fromArray = async function* (events: OpenAICompletionsStreamEvent[]): AsyncGenerator<OpenAICompletionsStreamEvent> {
  for (const event of events) yield event;
};

test('reassembleOpenAICompletionsEvents folds the Zhipu/GLM vLLM-fork final usage chunk as a no-op placeholder', async () => {
  // The Zhipu/GLM fork emits a final `choices: [{ index: 0 }]` (no text,
  // no finish_reason) carrying the usage block instead of OpenAI's
  // `choices: []`. The reassembler folds it as a no-op while still
  // surfacing the usage onto the result.
  const result = await reassembleOpenAICompletionsEvents(fromArray([
    chunk('hi'),
    chunk('!', 'stop'),
    {
      id: 'cmpl_test',
      object: 'text_completion',
      created: 123,
      model: 'text-davinci-003',
      choices: [{ index: 0 }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  ]));

  assertEquals(result.choices, [{ index: 0, text: 'hi!', finish_reason: 'stop' }]);
  assertEquals(result.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
});

const tokenLogprobs = (token: string, offset: number) => ({
  tokens: [token],
  token_logprobs: [offset === 0 ? null : -0.5],
  top_logprobs: [offset === 0 ? null : { [token]: -0.5 }],
  text_offset: [offset],
});

const logprobChunk = (index: number, token: string, offset: number): OpenAICompletionsStreamEvent => chunk('', null, {
  choices: [{ index, text: token, finish_reason: null, logprobs: tokenLogprobs(token, offset) }],
});

test('accumulates token logprobs before a terminal null and usage frame', async () => {
  const events = [
    logprobChunk(0, 'alpha', 0),
    logprobChunk(0, ' beta', 5),
    logprobChunk(0, ' gamma', 10),
    logprobChunk(0, ' delta', 16),
    chunk('', 'stop', { choices: [{ index: 0, text: '', finish_reason: 'stop', logprobs: null }] }),
    usageChunk,
  ];
  const original = structuredClone(events);
  const result = await reassembleOpenAICompletionsEvents(fromArray(events));

  assertEquals(result.choices, [{
    index: 0,
    text: 'alpha beta gamma delta',
    finish_reason: 'stop',
    logprobs: {
      tokens: ['alpha', ' beta', ' gamma', ' delta'],
      token_logprobs: [null, -0.5, -0.5, -0.5],
      top_logprobs: [null, { ' beta': -0.5 }, { ' gamma': -0.5 }, { ' delta': -0.5 }],
      text_offset: [0, 5, 10, 16],
    },
  }]);
  assertEquals(result.usage, usageChunk.usage);
  assertEquals(events, original);
});

test('preserves collected arrays across empty, null, and omitted logprob fields', async () => {
  const result = await reassembleOpenAICompletionsEvents(fromArray([
    chunk('', null, { choices: [{ index: 0, logprobs: null }] }),
    logprobChunk(0, 'x', 0),
    chunk('', null, { choices: [{ index: 0, logprobs: { tokens: [], token_logprobs: null, top_logprobs: [] } }] }),
    chunk('', 'stop', { choices: [{ index: 0, finish_reason: 'stop', logprobs: {} }] }),
    { ...usageChunk, choices: [{ index: 0 }] },
  ]));

  assertEquals(result.choices[0]?.logprobs, tokenLogprobs('x', 0));
});

test('fills model and created from later chunks even when an initial chunk already carries a stamped id', async () => {
  const result = await reassembleOpenAICompletionsEvents(fromArray([
    { id: 'cmpl-stamped', object: 'text_completion', created: rawJsonNumber('0.0'), model: '', choices: [] },
    { id: 'cmpl-stamped', object: 'text_completion', created: 1700000, model: 'davinci-002', choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }] },
  ]));
  assertEquals(result.id, 'cmpl-stamped');
  assertEquals(result.model, 'davinci-002');
  assertEquals(result.created, 1700000);
  assertEquals(result.choices[0]?.text, 'ok');
});
