import { expect, test } from 'vitest';

import { openaiChatCompletionsSpace } from '../../../src/pipelines/chat/openai-chat-completions/lib/facts.ts';
import { openaiChatCompletionsDial } from '../../../src/pipelines/chat/openai-chat-completions/stages/dial.ts';
import { normalizeDeepSeek } from '../../../src/pipelines/chat/openai-chat-completions/stages/normalize-deepseek.ts';
import { normalizeKimi } from '../../../src/pipelines/chat/openai-chat-completions/stages/normalize-kimi.ts';
import { normalizeMistral } from '../../../src/pipelines/chat/openai-chat-completions/stages/normalize-mistral.ts';
import { normalizeQwen } from '../../../src/pipelines/chat/openai-chat-completions/stages/normalize-qwen.ts';
import { createFilterIngressHeadersStage } from '../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { customPipelines } from '../../../src/pipelines/index.ts';
import { baseModel, baseUpstream, decodeJsonBody, runPipeline, sseBody } from '../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

test('DeepSeek and Kimi normalize chat request and response stream frames with DeepSeek precedence', async () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: 'hello',
    reasoning_opaque: 'drop-me',
    reasoning_items: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'previous reasoning' }] }],
  };
  const payload: UpstreamPayload<'openaiChatCompletions'> = {
    model: 'public-model',
    messages: [assistant],
    reasoning_effort: 'none',
    response_format: { type: 'json_schema', json_schema: { name: 'answer' } },
  };
  const { host, call } = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-deepseek', 'vendor-kimi'] },
      payload,
    },
    async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({
        model: 'native-model',
        messages: [{ role: 'assistant', content: 'hello', reasoning_content: 'previous reasoning' }],
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
        stream: true,
      });
      return sseBody(
        'data: {"choices":[{"index":0,"delta":{"reasoning_content":"new reasoning"}}],"usage":{"total_tokens":6,"cached_tokens":2,"prompt_cache_hit_tokens":3,"prompt_cache_miss_tokens":1}}\n\ndata: [DONE]\n\n',
      );
    },
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected chat stream');
  const stream = host.read(answer.outcome.stream);
  await expect(stream.next()).resolves.toEqual({
    done: false,
    value: {
      ok: true,
      value: {
        choices: [{ index: 0, delta: { reasoning_text: 'new reasoning' } }],
        usage: { total_tokens: 6, prompt_tokens_details: { cached_tokens: 3 } },
      },
    },
  });
  await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
});

test('Kimi normalizes flat cached_tokens when vendor-kimi is enabled alone and propagates terminal stream errors', async () => {
  const failure = new HttpTransportError(new Error('mid-stream reset'));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      ctrl.enqueue(new TextEncoder().encode('data: {"choices":[],"usage":{"total_tokens":5,"cached_tokens":4}}\n\n'));
    },
  });

  const { host, call, background } = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-kimi'] },
      payload: { model: 'public-model', messages: [] },
    },
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected chat stream');
  const stream = host.read(answer.outcome.stream);
  await expect(stream.next()).resolves.toEqual({
    done: false,
    value: {
      ok: true,
      value: { choices: [], usage: { total_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } },
    },
  });
  controller.error(failure);
  const errItem = await stream.next();
  expect(errItem.done).toBe(false);
  if (errItem.done || errItem.value.ok) throw new Error('Expected stream error');
  expect(errItem.value.error).toEqual({ kind: 'transport', cause: failure });
  await expect(stream.next()).resolves.toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('Qwen disables thinking and Mistral strictly narrows outbound request fields', async () => {
  const qwenRun = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-qwen'] },
      payload: { model: 'public-model', messages: [], reasoning_effort: 'none' },
    },
    async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({
        model: 'native-model',
        messages: [],
        enable_thinking: false,
        stream: true,
      });
      return sseBody('data: [DONE]\n\n');
    },
  );
  const qwenAnswer = await qwenRun.call;
  if (qwenAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of qwenRun.host.read(qwenAnswer.outcome.stream)) {
    // consume to done
  }
  qwenRun.host.discard(qwenRun.call);
  qwenRun.host.close();

  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: 'hello',
    refusal: null,
    reasoning_content: 'private',
  };
  const mistralRun = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-mistral'] },
      payload: {
        model: 'public-model',
        messages: [assistant],
        max_completion_tokens: 14,
        metadata: { user_id: 'gateway-only' },
        stream_options: { include_usage: true, continuous_usage_stats: true },
      },
    },
    async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({
        model: 'native-model',
        messages: [{ role: 'assistant', content: 'hello' }],
        max_tokens: 14,
        stream: true,
        stream_options: { include_usage: true },
      });
      return sseBody('data: [DONE]\n\n');
    },
  );
  const mistralAnswer = await mistralRun.call;
  if (mistralAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of mistralRun.host.read(mistralAnswer.outcome.stream)) {
    // consume to done
  }
  mistralRun.host.discard(mistralRun.call);
  mistralRun.host.close();
});

test('Mistral narrowing tolerates explicit null tools, tool_calls, function, and stream_options', async () => {
  const nullFieldsPayload = {
    model: 'public-model',
    messages: [
      { role: 'assistant', content: 'a', tool_calls: null, refusal: 'drop' },
      { role: 'assistant', content: 'b', tool_calls: [{ id: 'tc_1', type: 'function', function: null, extra: 'drop' }] },
    ],
    tools: null,
    stream_options: null,
  } as unknown as UpstreamPayload<'openaiChatCompletions'>;

  const firstRun = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-mistral'] },
      payload: nullFieldsPayload,
    },
    async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({
        model: 'native-model',
        messages: [
          { role: 'assistant', content: 'a', tool_calls: null },
          { role: 'assistant', content: 'b', tool_calls: [{ id: 'tc_1', type: 'function', function: null }] },
        ],
        tools: null,
        stream: true,
      });
      return sseBody('data: [DONE]\n\n');
    },
  );
  const firstAnswer = await firstRun.call;
  if (firstAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of firstRun.host.read(firstAnswer.outcome.stream)) {
    // consume to done
  }
  firstRun.host.discard(firstRun.call);
  firstRun.host.close();

  const nullToolFunctionPayload = {
    model: 'public-model',
    messages: [],
    tools: [{ type: 'function', function: null, extra: 'drop' }],
  } as unknown as UpstreamPayload<'openaiChatCompletions'>;

  const secondRun = runPipeline(
    customPipelines.openaiChatCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-mistral'] },
      payload: nullToolFunctionPayload,
    },
    async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({
        model: 'native-model',
        messages: [],
        tools: [{ type: 'function', function: null }],
        stream: true,
      });
      return sseBody('data: [DONE]\n\n');
    },
  );
  const secondAnswer = await secondRun.call;
  if (secondAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of secondRun.host.read(secondAnswer.outcome.stream)) {
    // consume to done
  }
  secondRun.host.discard(secondRun.call);
  secondRun.host.close();
});

test('all openaiChatCompletions stages preserve response canary and consume payload/wirePayload before httpTerminal', async () => {
  const canary = createResponseCanary(openaiChatCompletionsSpace);
  let sawPayloadAtTerminal = false;
  let sawWirePayloadAtTerminal = false;

  const inspectStage = canary.space.defineStage({
    name: 'test.inspectBeforeTerminal',
    through: {
      request: {
        needs: {
          'http.url': required<string>(),
          'http.body': required<Uint8Array | null>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {},
        provides: {},
        consumes: [],
      },
    },
    async execute(facts, scope) {
      sawPayloadAtTerminal = Object.hasOwn(facts, 'payload');
      sawWirePayloadAtTerminal = Object.hasOwn(facts, 'wirePayload');
      return await scope.next(facts);
    },
  });

  const pipeline = canary.space.compose('test.openaiChatCompletions.canary', {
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
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'openaiChatCompletions'>('bearer'),
      normalizeDeepSeek,
      normalizeQwen,
      normalizeKimi,
      normalizeMistral,
      openaiChatCompletionsDial,
      inspectStage,
      canary.inject,
    ],
    ending: httpTerminal,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, enabledFlags: ['vendor-deepseek', 'vendor-kimi', 'vendor-mistral'] },
      payload: { model: 'public-model', messages: [] },
    },
    { services: createTestUpstreamServices(async () => sseBody('data: [DONE]\n\n')) },
  );
  const answer = await call;
  expect(sawPayloadAtTerminal).toBe(false);
  expect(sawWirePayloadAtTerminal).toBe(false);
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of host.read(answer.outcome.stream)) {
    // consume
  }
  host.discard(call);
  host.close();
});
