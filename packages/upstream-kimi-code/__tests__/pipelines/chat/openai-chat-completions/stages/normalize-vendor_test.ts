import { expect, test } from 'vitest';

import { normalizeOpenAIChatCompletionsVendor } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/normalize-vendor.ts';
import { kimiCodeFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import type { FlagId, UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const runNormalize = async (
  enabledFlags: readonly FlagId[],
  payload: OpenAIChatCompletionsPayloadEx,
  events: readonly OpenAIChatCompletionsStreamEvent[],
) => {
  let seenPayload: OpenAIChatCompletionsPayloadEx | null = null;
  const canary = createResponseCanary(kimiCodeFactsFor<'openaiChatCompletions'>());
  const ending = canary.space.defineStage({
    name: 'test.ending',
    request: { needs: { payload: required<OpenAIChatCompletionsPayloadEx>() } },
    return: { provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() } },
    async execute(facts, scope) {
      seenPayload = facts.payload;
      const stream = scope.createStream(async function* () {
        for (const event of events) yield { ok: true, value: event };
      });
      return { outcome: { kind: 'stream', stream } };
    },
  });

  const pipeline = canary.space.compose('test.chat.normalize-vendor', {
    entry: {
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    exit: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
    stages: [canary.assert, normalizeOpenAIChatCompletionsVendor, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {
    model: stubUpstreamModelSnapshot({ enabledFlags }),
    payload,
  }, { services: createTestUpstreamServices() });
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  const output = await Array.fromAsync(host.read(answer.outcome.stream));
  host.discard(call);
  host.close();
  return { seenPayload, output };
};

test('normalize-vendor synthesizes DeepSeek reasoning_content from reasoning_items and preserves response canary', async () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: 'answer',
    reasoning_items: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'part 1 ' }, { type: 'summary_text', text: 'part 2' }] }],
  };
  const { seenPayload, output } = await runNormalize(
    ['vendor-deepseek'],
    { model: 'm', messages: [assistant, { role: 'user', content: 'next' }] },
    [{ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }],
  );
  expect(seenPayload).toEqual({
    model: 'm',
    messages: [
      { role: 'assistant', content: 'answer', reasoning_content: 'part 1 part 2' },
      { role: 'user', content: 'next' },
    ],
  });
  expect(output).toHaveLength(1);
});

test('normalize-vendor preserves canary on passthrough and narrows Mistral fields', async () => {
  const passthrough = await runNormalize([], { model: 'm', messages: [] }, []);
  expect(passthrough.seenPayload).toEqual({ model: 'm', messages: [] });
  expect(passthrough.output).toEqual([]);

  const mistral = await runNormalize(['vendor-mistral'], {
    model: 'm',
    messages: [
      { role: 'developer', content: 'keep developer untouched' },
      { role: 'user', content: 'hi', name: 'dropped' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'fn', arguments: '{}' } }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'tc_1' },
    ],
    tools: [{ type: 'function', function: { name: 'fn', description: 'desc', parameters: { type: 'object' }, strict: true } }],
    stream_options: { continuous_usage_stats: true },
  }, []);
  expect(mistral.seenPayload).toEqual({
    model: 'm',
    messages: [
      { role: 'developer', content: 'keep developer untouched' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'fn', arguments: '{}' } }] },
      { role: 'tool', content: 'ok', tool_call_id: 'tc_1' },
    ],
    tools: [{ type: 'function', function: { name: 'fn', description: 'desc', parameters: { type: 'object' }, strict: true } }],
  });
});

test('normalize-vendor preserves null tools, null tool_calls, and non-object function fields under Mistral', async () => {
  const nullFieldsPayload: OpenAIChatCompletionsPayloadEx = JSON.parse(JSON.stringify({
    model: 'm',
    messages: [
      { role: 'assistant', content: 'hi', tool_calls: null, refusal: null },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc_1', type: 'function', function: null, extra: true }],
      },
    ],
    tools: null,
    metadata: { user_id: 'drop' },
  }));
  const nullFields = await runNormalize(['vendor-mistral'], nullFieldsPayload, []);
  expect(nullFields.seenPayload).toEqual({
    model: 'm',
    messages: [
      { role: 'assistant', content: 'hi', tool_calls: null },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: null }] },
    ],
    tools: null,
  });

  const nullToolFnPayload: OpenAIChatCompletionsPayloadEx = JSON.parse(JSON.stringify({
    model: 'm',
    messages: [],
    tools: [{ type: 'function', function: null, extra: true }],
  }));
  const nullToolFn = await runNormalize(['vendor-mistral'], nullToolFnPayload, []);
  expect(nullToolFn.seenPayload).toEqual({
    model: 'm',
    messages: [],
    tools: [{ type: 'function', function: null }],
  });
});

test('normalize-vendor gives DeepSeek prompt_cache_hit_tokens precedence over Kimi cached_tokens on dual-flag responses', async () => {
  const bothPresent: OpenAIChatCompletionsStreamEvent & {
    usage: NonNullable<OpenAIChatCompletionsStreamEvent['usage']> & {
      cached_tokens: number;
      prompt_cache_hit_tokens: number;
      prompt_cache_miss_tokens: number;
    };
  } = {
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      cached_tokens: 2,
      prompt_cache_hit_tokens: 7,
      prompt_cache_miss_tokens: 3,
      prompt_tokens_details: { audio_tokens: 0 },
    },
  };
  const missAndKimi: OpenAIChatCompletionsStreamEvent & {
    usage: NonNullable<OpenAIChatCompletionsStreamEvent['usage']> & {
      cached_tokens: number;
      prompt_cache_miss_tokens: number;
    };
  } = {
    id: 'c2',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      cached_tokens: 4,
      prompt_cache_miss_tokens: 6,
    },
  };

  const { output } = await runNormalize(
    ['vendor-deepseek', 'vendor-kimi'],
    { model: 'm', messages: [] },
    [bothPresent, missAndKimi],
  );
  expect(output).toEqual([
    {
      ok: true,
      value: {
        id: 'c1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'm',
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12,
          prompt_tokens_details: { audio_tokens: 0, cached_tokens: 7 },
        },
      },
    },
    {
      ok: true,
      value: {
        id: 'c2',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'm',
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      },
    },
  ]);
});
