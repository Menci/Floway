import { expect, test } from 'vitest';

import { normalizeChatCompletions } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/vendor-normalization.ts';
import { ollamaFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { HttpTransportError } from '@floway-dev/http';
import { asEntry, createHostScope, required, type Result } from '@floway-dev/pipeline';
import { parseJSONWithRawNumbers } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import type { FlagId, ProtocolStreamError, UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const baseSpace = ollamaFactsFor<'openaiChatCompletions'>().extend<object, { forwarded: UpstreamPayload<'openaiChatCompletions'> }>();

const runNormalization = (
  payload: UpstreamPayload<'openaiChatCompletions'>,
  flags: readonly FlagId[],
  streamItems?: readonly Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>[],
) => {
  const canary = createResponseCanary(baseSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: {
      provides: {
        forwarded: required<UpstreamPayload<'openaiChatCompletions'>>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(facts, scope) {
      if (streamItems === undefined) {
        return {
          forwarded: facts.payload,
          outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'boom' } } },
        };
      }
      const stream = scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>(async function* () {
        for (const item of streamItems) yield item;
      });
      return {
        forwarded: facts.payload,
        outcome: { kind: 'stream', stream },
      };
    },
  });
  const pipeline = canary.space.compose('test.chat-vendor-normalization', {
    entry: {
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      forwarded: required<UpstreamPayload<'openaiChatCompletions'>>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [canary.assert, normalizeChatCompletions, canary.inject],
    ending: terminal,
  });
  const background: Promise<unknown>[] = [];
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { background.push(work); } });
  const call = host.run(
    asEntry(pipeline),
    { payload, model: stubUpstreamModelSnapshot({ enabledFlags: [...flags] }) },
    { services: createTestUpstreamServices() },
  );
  return { host, call, background };
};

test('DeepSeek normalizes outbound request controls, reasoning replay, and inbound stream events including raw numbers and Err termination', async () => {
  const fromSummary: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: null,
    reasoning_opaque: 'sig',
    reasoning_items: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'part 1 ' }, { type: 'summary_text', text: 'part 2' }] }],
  };
  const fromText: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: 'hi',
    reasoning_text: 'direct reasoning',
    reasoning_opaque: 'sig-2',
  };
  const payload: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'deepseek',
    messages: [{ role: 'user', content: 'hello' }, fromSummary, fromText],
    reasoning_effort: 'none',
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' } } },
  };
  const rawHit = parseJSONWithRawNumbers('4.0');
  const wireChunk = {
    id: 'chunk-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek',
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'step' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_cache_hit_tokens: rawHit, prompt_cache_miss_tokens: 6 },
  } as unknown as OpenAIChatCompletionsStreamEvent;
  const transportErr: ProtocolStreamError = { kind: 'transport', cause: new HttpTransportError(new Error('stream broke')) };

  const { host, call, background } = runNormalization(payload, ['vendor-deepseek'], [
    { ok: true, value: wireChunk },
    { ok: false, error: transportErr },
  ]);
  const answer = await call;
  expect(answer.forwarded).toEqual({
    model: 'deepseek',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: null, reasoning_content: 'part 1 part 2' },
      { role: 'assistant', content: 'hi', reasoning_content: 'direct reasoning' },
    ],
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
  });
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream outcome');
  const cursor = host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({
    done: false,
    value: {
      ok: true,
      value: {
        id: 'chunk-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'deepseek',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'step' } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 4 } },
      },
    },
  });
  expect(await cursor.next()).toEqual({ done: false, value: { ok: false, error: transportErr } });
  expect(background).toHaveLength(0);
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('Kimi remaps flat cached_tokens onto prompt_tokens_details without altering requests', async () => {
  const payload: UpstreamPayload<'openaiChatCompletions'> = { model: 'kimi', messages: [{ role: 'user', content: 'hi' }] };
  const chunk = {
    id: 'chunk-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'kimi',
    choices: [],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, cached_tokens: 9 },
  } as unknown as OpenAIChatCompletionsStreamEvent;
  const { host, call } = runNormalization(payload, ['vendor-kimi'], [{ ok: true, value: chunk }]);
  const answer = await call;
  expect(answer.forwarded).toBe(payload);
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream outcome');
  const items = await Array.fromAsync(host.read(answer.outcome.stream));
  expect(items).toEqual([{
    ok: true,
    value: {
      id: 'chunk-1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'kimi',
      choices: [],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 9 } },
    },
  }]);
  host.discard(call);
  host.close();
});

test('Qwen rewrites reasoning_effort none into enable_thinking false', async () => {
  const payload: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'qwen3',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'none',
  };
  const { host, call } = runNormalization(payload, ['vendor-qwen']);
  const answer = await call;
  expect(answer.forwarded).toEqual({
    model: 'qwen3',
    messages: [{ role: 'user', content: 'hi' }],
    enable_thinking: false,
  });
  host.discard(call);
  host.close();
});

test('Mistral narrows request, messages, tools, tool calls, and stream_options onto Mistral-allowed fields', async () => {
  const payload = {
    model: 'mistral',
    messages: [
      { role: 'system', content: 'sys', name: 'dropped' },
      { role: 'user', content: 'hi', name: 'dropped' },
      {
        role: 'assistant',
        content: null,
        prefix: true,
        reasoning_text: 'dropped',
        tool_calls: [{ id: 'tc1', type: 'function', index: 0, extra: true, function: { name: 'fn', arguments: '{}', extra: true } }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'tc1', name: 'fn', extra: true },
    ],
    max_completion_tokens: 256,
    store: true,
    stream_options: { include_usage: true, continuous_usage_stats: true },
    tools: [{ type: 'function', extra: true, function: { name: 'fn', description: 'desc', parameters: {}, strict: true, extra: true } }],
    random_seed: 42,
  } as unknown as UpstreamPayload<'openaiChatCompletions'>;

  const { host, call } = runNormalization(payload, ['vendor-mistral']);
  const answer = await call;
  expect(answer.forwarded).toEqual({
    model: 'mistral',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        prefix: true,
        tool_calls: [{ id: 'tc1', type: 'function', index: 0, function: { name: 'fn', arguments: '{}' } }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'tc1', name: 'fn' },
    ],
    max_tokens: 256,
    stream_options: { include_usage: true },
    tools: [{ type: 'function', function: { name: 'fn', description: 'desc', parameters: {}, strict: true } }],
    random_seed: 42,
  });
  host.discard(call);
  host.close();
});

test('Mistral preserves explicit null tools and tool_calls without crashing on non-arrays or non-objects', async () => {
  const payload = {
    model: 'mistral',
    messages: [
      { role: 'assistant', content: 'done', tool_calls: null, extra: 'dropped' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: null, extra: 'dropped' }] },
    ],
    tools: null,
    stream_options: null,
    store: true,
  } as unknown as UpstreamPayload<'openaiChatCompletions'>;

  const { host, call } = runNormalization(payload, ['vendor-mistral']);
  const answer = await call;
  expect(answer.forwarded).toEqual({
    model: 'mistral',
    messages: [
      { role: 'assistant', content: 'done', tool_calls: null },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: null }] },
    ],
    tools: null,
  });
  host.discard(call);
  host.close();
});
