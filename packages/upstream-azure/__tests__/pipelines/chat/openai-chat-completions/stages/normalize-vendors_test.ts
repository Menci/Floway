import { expect, test } from 'vitest';

import { normalizeAzureOpenAIChatCompletionsVendors } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/normalize-vendors.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required, type Result } from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  createResponseCanary,
  createTestUpstreamServices,
  stubUpstreamModelSnapshot,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type FlagId,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const space = upstreamFactsFor<'openaiChatCompletions'>();

const runStage = async (options: {
  readonly flags: readonly FlagId[];
  readonly payload: OpenAIChatCompletionsPayloadEx;
  readonly events?: readonly Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>[];
  readonly errorOutcome?: UpstreamOutcome<'openaiChatCompletions'>;
}) => {
  const canary = createResponseCanary(space);
  let forwardedPayload: OpenAIChatCompletionsPayloadEx | undefined;

  const ending = space.defineStage({
    name: 'test.ending',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(facts, scope) {
      forwardedPayload = facts.payload;
      if (options.errorOutcome !== undefined) return { http: null, outcome: options.errorOutcome };
      const items = options.events ?? [];
      const stream = scope.createStream(async function* () {
        for (const item of items) yield item;
      });
      return { http: null, outcome: { kind: 'stream', stream } };
    },
  });

  const entry = asEntry(canary.space.compose('test.chat-normalize-vendors', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [canary.assert, normalizeAzureOpenAIChatCompletionsVendors, canary.inject],
    ending,
  }));

  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => { background.push(work); },
  });
  const call = host.run(entry, {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ kind: 'azure' }),
    model: stubUpstreamModelSnapshot({ enabledFlags: options.flags }),
    payload: options.payload,
  }, { services: createTestUpstreamServices() });

  const answer = await call;
  const received: Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>[] = [];
  if (answer.outcome.kind === 'stream') {
    for await (const item of host.read(answer.outcome.stream)) received.push(item);
  }
  host.discard(call);
  host.close();
  await Promise.all(background);

  return { forwardedPayload: forwardedPayload!, outcome: answer.outcome, received };
};

test('leaves payload and stream untouched by identity when no vendor flags are enabled', async () => {
  const payload: OpenAIChatCompletionsPayloadEx = {
    model: 'gpt-5',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'none',
  };
  const event: OpenAIChatCompletionsStreamEvent = {
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-5',
    choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
  };
  const { forwardedPayload, received } = await runStage({ flags: [], payload, events: [{ ok: true, value: event }] });
  expect(forwardedPayload).toEqual(payload);
  expect(received).toEqual([{ ok: true, value: event }]);
});

test('DeepSeek rewrites outbound reasoning, json_schema, reasoning_items, and inbound deltas/usage', async () => {
  const assistantWithText: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: null,
    reasoning_text: 'because',
    reasoning_opaque: 'opaque-sig',
    reasoning_items: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'ignored' }] }],
  };
  const assistantWithSummary: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: null,
    reasoning_items: [{
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'step 1. ' }, { type: 'summary_text', text: 'step 2.' }],
    }],
  };
  const payload: OpenAIChatCompletionsPayloadEx = {
    model: 'deepseek-r1',
    messages: [assistantWithText, assistantWithSummary],
    reasoning_effort: 'none',
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'out', schema: { type: 'object' } },
    },
  };
  const inboundChunk = {
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek-r1',
    choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 70,
      prompt_cache_miss_tokens: 30,
      prompt_tokens_details: { audio_tokens: 0 },
    },
  } as unknown as OpenAIChatCompletionsStreamEvent;

  const { forwardedPayload, received } = await runStage({
    flags: ['vendor-deepseek'],
    payload,
    events: [{ ok: true, value: inboundChunk }],
  });

  expect(forwardedPayload).toEqual({
    model: 'deepseek-r1',
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
    messages: [
      { role: 'assistant', content: null, reasoning_content: 'because' },
      { role: 'assistant', content: null, reasoning_content: 'step 1. step 2.' },
    ],
  });
  expect(received).toEqual([{
    ok: true,
    value: {
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-r1',
      choices: [{ index: 0, delta: { reasoning_text: 'thinking...' }, finish_reason: null }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { audio_tokens: 0, cached_tokens: 70 },
      },
    },
  }]);
  expect(assistantWithText.reasoning_text).toBe('because');
});

test('Kimi remaps flat usage.cached_tokens and DeepSeek takes precedence when both are enabled', async () => {
  const inboundChunk = {
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      cached_tokens: 5,
      prompt_cache_hit_tokens: 6,
      prompt_cache_miss_tokens: 4,
    },
  } as unknown as OpenAIChatCompletionsStreamEvent;

  const kimiOnly = await runStage({
    flags: ['vendor-kimi'],
    payload: { model: 'm', messages: [] },
    events: [{ ok: true, value: inboundChunk }],
  });
  expect(kimiOnly.received).toEqual([{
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
        prompt_cache_hit_tokens: 6,
        prompt_cache_miss_tokens: 4,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    },
  }]);

  const both = await runStage({
    flags: ['vendor-deepseek', 'vendor-kimi'],
    payload: { model: 'm', messages: [] },
    events: [{ ok: true, value: inboundChunk }],
  });
  expect(both.received).toEqual([{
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
        prompt_tokens_details: { cached_tokens: 6 },
      },
    },
  }]);
});

test('Qwen rewrites reasoning_effort none to enable_thinking false and leaves other efforts intact', async () => {
  const disabled = await runStage({
    flags: ['vendor-qwen'],
    payload: { model: 'qwen', messages: [], reasoning_effort: 'none' },
  });
  expect(disabled.forwardedPayload).toEqual({ model: 'qwen', messages: [], enable_thinking: false });

  const high = await runStage({
    flags: ['vendor-qwen'],
    payload: { model: 'qwen', messages: [], reasoning_effort: 'high' },
  });
  expect(high.forwardedPayload).toEqual({ model: 'qwen', messages: [], reasoning_effort: 'high' });
});

test('Mistral narrows request, messages, tool calls, tools, stream_options, and renames max_completion_tokens', async () => {
  const payload = {
    model: 'mistral-large',
    max_completion_tokens: 2048,
    metadata: { user_id: 'secret-session' },
    user: 'private-user',
    random_seed: 7,
    safe_prompt: false,
    stream_options: { include_usage: true, continuous_usage_stats: true },
    messages: [
      { role: 'developer', content: 'keep developer intact', name: 'ops' },
      { role: 'system', content: 'be brief', name: 'dropped' },
      { role: 'user', content: 'hi', name: 'dropped' },
      {
        role: 'assistant',
        content: 'hello',
        prefix: false,
        refusal: null,
        reasoning_content: 'dropped',
        tool_calls: [{
          id: 'tc_1',
          type: 'function',
          index: 0,
          extra: 1,
          function: { name: 'lookup', arguments: '{}', extra: 2 },
        }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'tc_1', name: 'lookup', extra: 3 },
    ],
    tools: [{
      type: 'function',
      extra: 1,
      function: { name: 'lookup', description: 'desc', parameters: {}, strict: true, extra: 2 },
    }],
  } as unknown as OpenAIChatCompletionsPayloadEx;

  const { forwardedPayload } = await runStage({ flags: ['vendor-mistral'], payload });
  expect(forwardedPayload).toEqual({
    model: 'mistral-large',
    max_tokens: 2048,
    random_seed: 7,
    safe_prompt: false,
    stream_options: { include_usage: true },
    messages: [
      { role: 'developer', content: 'keep developer intact', name: 'ops' },
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'hello',
        prefix: false,
        tool_calls: [{ id: 'tc_1', type: 'function', index: 0, function: { name: 'lookup', arguments: '{}' } }],
      },
      { role: 'tool', content: 'ok', tool_call_id: 'tc_1', name: 'lookup' },
    ],
    tools: [{
      type: 'function',
      function: { name: 'lookup', description: 'desc', parameters: {}, strict: true },
    }],
  });

  const droppedStreamOptions = await runStage({
    flags: ['vendor-mistral'],
    payload: {
      model: 'mistral-large',
      max_tokens: 100,
      max_completion_tokens: 2048,
      messages: [],
      stream_options: { continuous_usage_stats: true },
    },
  });
  expect(droppedStreamOptions.forwardedPayload).toEqual({
    model: 'mistral-large',
    max_tokens: 100,
    messages: [],
  });
  expect(Object.hasOwn(droppedStreamOptions.forwardedPayload, 'stream_options')).toBe(false);
});

test('forwards terminal stream Err and passes scalar error outcomes through untouched', async () => {
  const failure = new HttpTransportError(new Error('stream dropped'));
  const streamed = await runStage({
    flags: ['vendor-kimi'],
    payload: { model: 'm', messages: [] },
    events: [{ ok: false, error: { kind: 'transport', cause: failure } }],
  });
  expect(streamed.received).toEqual([{ ok: false, error: { kind: 'transport', cause: failure } }]);

  const scalarError: UpstreamOutcome<'openaiChatCompletions'> = {
    kind: 'error',
    source: 'upstream',
    error: { error: { type: 'server_error', message: 'boom' } },
  };
  const errored = await runStage({
    flags: ['vendor-deepseek'],
    payload: { model: 'm', messages: [] },
    errorOutcome: scalarError,
  });
  expect(errored.outcome).toEqual(scalarError);
});
