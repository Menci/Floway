import { expect, expectTypeOf, test } from 'vitest';

import { kimiCodeUpstreamModule } from '../../src/index.ts';
import { MAX_KIMI_CODE_COUNT_TOKENS_BODY_BYTES, MAX_KIMI_CODE_ERROR_BODY_BYTES } from '../../src/pipelines/common/lib/response.ts';
import { createKimiCodePipelines } from '../../src/pipelines/index.ts';
import type { KimiCodeService } from '../../src/probe.ts';
import { config, rawModel, record, speedCatalog } from '../fixtures.ts';
import { HttpTransportError, type Fetcher, type FetchInit } from '@floway-dev/http';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { priceRequest } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import { sseResponse } from '@floway-dev/test-utils';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type UpstreamEntryFacts,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstream = toUpstreamSnapshot(record({
  config: { ...config, region: 'overseas' },
  proxyFallbackList: [{ id: 'proxy_primary' }],
}));
const model: UpstreamModel = {
  id: 'kimi-k3.1-pro',
  upstreamModelId: 'native',
  upstreamData: { standardModelId: 'native', fastModelId: 'native-fast' },
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  limits: {},
  enabledFlags: new Set(['vendor-kimi']),
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
};
const headersBase: [string, string][] = [
  ['authorization', 'Floway authorization'],
  ['anthropic-beta', 'one'],
  ['Anthropic-Beta', 'two'],
  ['x-client-secret', 'hidden'],
];
const requestBase = {
  'http.headers': headersBase,
  model: toUpstreamModelSnapshot(model),
  upstream,
};
const chatRequest: UpstreamEntryFacts<'openaiChatCompletions'> = {
  ...requestBase,
  payload: { model: model.id, messages: [], service_tier: 'fast', stream: false },
};
const countRequest: UpstreamEntryFacts<'anthropicMessagesCountTokens'> = {
  ...requestBase,
  payload: { model: model.id, messages: [], speed: 'fast' },
};

const noProbes: KimiCodeService = { refreshProbes: async () => {} };

const decodeJsonBody = (init: FetchInit): unknown => {
  if (!(init.body instanceof Uint8Array)) throw new Error('Expected Uint8Array JSON body');
  return JSON.parse(new TextDecoder().decode(init.body));
};

const runPipeline = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  options: { signal?: AbortSignal; expectedUpstream?: UpstreamSnapshot } = {},
) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: options.signal ?? new AbortController().signal,
    waitUntil: work => {
      background.push(work);
      void work.catch(() => {});
    },
  });
  const call = host.run(asEntry(pipeline), facts, {
    services: {
      fetcher: async requested => {
        expect(requested).toEqual(options.expectedUpstream ?? facts.upstream);
        return fetcher;
      },
    },
  });
  return { host, call, background };
};

const catalogFacts = async (id: string, catalog = speedCatalog()) => {
  const baseRecord = record();
  const models = await kimiCodeUpstreamModule.getModels(baseRecord, async url => {
    expect(url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: catalog });
  });
  const found = models.find(entry => entry.id === id);
  if (found === undefined) throw new Error(`Fixture catalog has no ${id}`);
  return {
    'http.headers': [] as [string, string][],
    model: toUpstreamModelSnapshot(found),
    upstream: toUpstreamSnapshot(baseRecord),
  };
};

const unexpectedDial: Fetcher = async () => { throw new Error('Unexpected dial'); };
const messagesSse = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';

test('exposes an exact closed four-operation Kimi Code pipeline surface', () => {
  const pipelines = createKimiCodePipelines(noProbes);
  expectTypeOf(pipelines.openaiChatCompletions).toEqualTypeOf<UpstreamPipeline<'openaiChatCompletions', UpstreamServices>>();
  expectTypeOf(pipelines.openaiResponses).toEqualTypeOf<UpstreamPipeline<'openaiResponses', UpstreamServices>>();
  expectTypeOf(pipelines.anthropicMessages).toEqualTypeOf<UpstreamPipeline<'anthropicMessages', UpstreamServices>>();
  expectTypeOf(pipelines.anthropicMessagesCountTokens).toEqualTypeOf<UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices>>();
  expect(Object.keys(pipelines).sort()).toEqual([
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'openaiChatCompletions',
    'openaiResponses',
  ]);
});

test('Chat Completions sends chosen wire model, unwraps Secret auth, normalizes Kimi cached tokens, and completes without [DONE]', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const payload = { ...chatRequest.payload, thinking: { type: 'disabled' }, vendor_extension: { arbitrary: 'kept' } };
  const { host, call, background } = runPipeline(pipelines.openaiChatCompletions, { ...chatRequest, payload }, async (url, init) => {
    expect(url).toBe('https://api.kimi.ai/coding/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual([
      ['content-type', 'application/json'],
      ['authorization', `Bearer ${config.apiKey}`],
    ]);
    expect(decodeJsonBody(init)).toEqual({ ...payload, model: 'native-fast', service_tier: 'priority', stream: true });
    return sseResponse('data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10,"cached_tokens":3,"prompt_tokens_details":{"audio_tokens":0}}}\n\n');
  });
  const answer = await call;
  expect(answer.http).toMatchObject({ status: 200, body: null });
  expect(answer.usageModelKey).toBe('native-fast');
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
  const cursor = host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({
    done: false,
    value: {
      ok: true,
      value: {
        choices: [],
        service_tier: 'priority',
        usage: {
          prompt_tokens: 8,
          completion_tokens: 2,
          total_tokens: 10,
          prompt_tokens_details: { audio_tokens: 0, cached_tokens: 3 },
        },
      },
    },
  });
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('Chat Completions applies the selected DeepSeek dialect in both directions', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const assistant: OpenAIChatCompletionsAssistantMessageEx = {
    role: 'assistant',
    content: 'prior answer',
    reasoning_text: 'prior thought',
    reasoning_opaque: 'sig',
  };
  const { host, call, background } = runPipeline(pipelines.openaiChatCompletions, {
    ...chatRequest,
    model: toUpstreamModelSnapshot({ ...model, enabledFlags: new Set(['vendor-deepseek']) }),
    payload: {
      ...chatRequest.payload,
      messages: [assistant],
      reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 'result' } },
    },
  }, async (_url, init) => {
    expect(decodeJsonBody(init)).toEqual({
      model: 'native-fast',
      messages: [{ role: 'assistant', content: 'prior answer', reasoning_content: 'prior thought' }],
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      service_tier: 'priority',
      stream: true,
    });
    return sseResponse('data: {"choices":[{"delta":{"reasoning_content":"thought"}}],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10,"prompt_cache_hit_tokens":3,"prompt_cache_miss_tokens":5}}\n\n');
  });
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
  const cursor = host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({
    done: false,
    value: {
      ok: true,
      value: {
        choices: [{ delta: { reasoning_text: 'thought' } }],
        service_tier: 'priority',
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, prompt_tokens_details: { cached_tokens: 3 } },
      },
    },
  });
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('Chat Completions applies the selected Qwen and Mistral dialects', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const qwen = runPipeline(pipelines.openaiChatCompletions, {
    ...chatRequest,
    model: toUpstreamModelSnapshot({ ...model, enabledFlags: new Set(['vendor-qwen']) }),
    payload: { ...chatRequest.payload, reasoning_effort: 'none' },
  }, async (_url, init) => {
    expect(decodeJsonBody(init)).toEqual({
      model: 'native-fast',
      messages: [],
      enable_thinking: false,
      service_tier: 'priority',
      stream: true,
    });
    return new Response('upstream fixture', { status: 400 });
  });
  await expect(qwen.call).resolves.toMatchObject({ outcome: { kind: 'error', source: 'upstream' } });
  qwen.host.discard(qwen.call);
  qwen.host.close();
  await Promise.all(qwen.background);

  const assistant: OpenAIChatCompletionsAssistantMessageEx = { role: 'assistant', content: 'prior answer', reasoning_text: 'prior thought' };
  const mistralPayload = {
    ...chatRequest.payload,
    messages: [assistant],
    max_completion_tokens: 19,
    metadata: { user_id: 'private' },
    stream_options: { include_usage: true, continuous_usage_stats: true },
    safe_prompt: false,
  };
  const mistral = runPipeline(pipelines.openaiChatCompletions, {
    ...chatRequest,
    model: toUpstreamModelSnapshot({ ...model, enabledFlags: new Set(['vendor-mistral']) }),
    payload: mistralPayload,
  }, async (_url, init) => {
    expect(decodeJsonBody(init)).toEqual({
      model: 'native-fast',
      messages: [{ role: 'assistant', content: 'prior answer' }],
      max_tokens: 19,
      stream_options: { include_usage: true },
      safe_prompt: false,
      service_tier: 'priority',
      stream: true,
    });
    return new Response('upstream fixture', { status: 400 });
  });
  await expect(mistral.call).resolves.toMatchObject({ outcome: { kind: 'error', source: 'upstream' } });
  mistral.host.discard(mistral.call);
  mistral.host.close();
  await Promise.all(mistral.background);
});

test('Responses rewrites disabled reasoning for selected DeepSeek and Qwen models', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  for (const [flag, expectedField] of [['vendor-deepseek', { thinking: { type: 'disabled' } }], ['vendor-qwen', { enable_thinking: false }]] as const) {
    const { host, call, background } = runPipeline(pipelines.openaiResponses, {
      ...requestBase,
      model: toUpstreamModelSnapshot({ ...model, enabledFlags: new Set([flag]) }),
      payload: { model: model.id, input: [], reasoning: { effort: 'none' } },
    }, async (_url, init) => {
      expect(decodeJsonBody(init)).toEqual({ model: 'native', input: [], ...expectedField, stream: true });
      return new Response('upstream fixture', { status: 400 });
    });
    await expect(call).resolves.toMatchObject({ outcome: { kind: 'error', source: 'upstream' } });
    host.discard(call);
    host.close();
    await Promise.all(background);
  }
});

for (const protocol of ['chat', 'responses'] as const) {
  test.each([
    ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed', 'priority'],
    ['kimi-k3', 'priority', 'k3', 'default'],
    ['kimi-k3.1-pro', 'future-tier', 'k3.1-pro', 'future-tier'],
  ])(`${protocol} selects %s at %s using %s and reports %s`, async (id, tier, wireModel, wireTier) => {
    const pipelines = createKimiCodePipelines(noProbes);
    const facts = await catalogFacts(id);
    const path = protocol === 'chat' ? 'chat/completions' : 'responses';
    const upstreamTier = tier === 'future-tier' ? tier : 'default';
    const fetcher: Fetcher = async (url, init) => {
      expect(url).toBe(`https://api.kimi.com/coding/v1/${path}`);
      expect(decodeJsonBody(init)).toMatchObject({ model: wireModel, stream: true, service_tier: wireTier, vendor_extension: 'kept' });
      if (protocol === 'chat') {
        return sseResponse(`data: ${JSON.stringify({ model: wireModel, choices: [], service_tier: upstreamTier })}\n\ndata: [DONE]\n\n`, 200, { 'x-upstream': 'kept' });
      }
      const completed = { type: 'response.completed', response: { id: 'turn', model: wireModel, service_tier: upstreamTier, status: 'completed', output: [] } };
      return sseResponse(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, 200, { 'x-upstream': 'kept' });
    };
    const common = { model: id, service_tier: tier, vendor_extension: 'kept' };
    if (protocol === 'chat') {
      const { host, call, background } = runPipeline(pipelines.openaiChatCompletions, { ...facts, payload: { ...common, messages: [] } }, fetcher);
      const answer = await call;
      expect(answer.usageModelKey ?? facts.model.upstreamModelId).toBe(wireModel);
      expect(answer.http?.headers).toContainEqual(['x-upstream', 'kept']);
      if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
      const events = await Array.fromAsync(host.read(answer.outcome.stream));
      expect(events).toEqual([{ ok: true, value: expect.objectContaining({ model: wireModel, service_tier: wireTier }) }]);
      host.discard(call);
      host.close();
      await Promise.all(background);
    } else {
      const { host, call, background } = runPipeline(pipelines.openaiResponses, { ...facts, payload: { ...common, input: [] } }, fetcher);
      const answer = await call;
      expect(answer.usageModelKey ?? facts.model.upstreamModelId).toBe(wireModel);
      expect(answer.http?.headers).toContainEqual(['x-upstream', 'kept']);
      if (answer.outcome.kind !== 'stream') throw new Error('Expected Responses stream');
      const events = await Array.fromAsync(host.read(answer.outcome.stream));
      expect(events.at(-1)).toMatchObject({ ok: true, value: { type: 'response.completed', response: { model: wireModel, service_tier: wireTier } } });
      host.discard(call);
      host.close();
      await Promise.all(background);
    }
    if (wireTier === 'priority') {
      expect(priceRequest(facts.model.pricing!, { serviceTier: wireTier }).rates?.input_tokens).toBe('0.000004');
    }
  });
}

test('Messages selects requested lane, strips known speed, preserves repeated Anthropic beta headers, and stamps usage speed', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const { host, call, background } = runPipeline(pipelines.anthropicMessages, {
    ...requestBase,
    payload: { model: model.id, messages: [], max_tokens: 64, speed: 'fast' },
  }, async (url, init) => {
    expect(url).toBe('https://api.kimi.ai/coding/v1/messages');
    expect(decodeJsonBody(init)).toEqual({ model: 'native-fast', messages: [], max_tokens: 64, stream: true });
    expect(init.headers).toEqual([
      ['anthropic-beta', 'one'],
      ['Anthropic-Beta', 'two'],
      ['content-type', 'application/json'],
      ['authorization', `Bearer ${config.apiKey}`],
    ]);
    return sseResponse(messagesSse);
  });
  const answer = await call;
  expect(answer.usageModelKey).toBe('native-fast');
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Messages stream');
  const cursor = host.read(answer.outcome.stream);
  expect(await cursor.next()).toMatchObject({ done: false, value: { ok: true, value: { type: 'message_start', message: { usage: { speed: 'fast' } } } } });
  expect(await cursor.next()).toMatchObject({ done: false, value: { ok: true, value: { type: 'message_stop' } } });
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('Messages forwards unknown future speed verbatim and maps opaque fast families to catalog wire ids', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const facts = await catalogFacts('kimi-k9.9-code', [
    rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Code' }),
    rawModel({ id: 'kimi-for-coding-highspeed', display_name: 'K9.9 Code Highspeed' }),
  ]);

  const future = runPipeline(pipelines.anthropicMessages, {
    ...facts,
    payload: { model: facts.model.id, messages: [], max_tokens: 64, speed: 'future-speed' },
  }, async (_url, init) => {
    expect(decodeJsonBody(init)).toMatchObject({ model: 'kimi-for-coding', speed: 'future-speed' });
    return sseResponse(messagesSse);
  });
  const futureAnswer = await future.call;
  expect(futureAnswer).not.toHaveProperty('usageModelKey');
  if (futureAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  const futureEvents = await Array.fromAsync(future.host.read(futureAnswer.outcome.stream));
  const futureStart = futureEvents[0];
  if (!futureStart?.ok || futureStart.value.type !== 'message_start') throw new Error('Expected message_start');
  expect(futureStart.value.message.usage).not.toHaveProperty('speed');
  future.host.discard(future.call);
  future.host.close();
  await Promise.all(future.background);

  const opaqueFast = runPipeline(pipelines.anthropicMessages, {
    ...facts,
    payload: { model: facts.model.id, messages: [], max_tokens: 64, speed: 'fast' },
  }, async (_url, init) => {
    expect(decodeJsonBody(init)).toMatchObject({ model: 'kimi-for-coding-highspeed' });
    return sseResponse(messagesSse);
  });
  const opaqueAnswer = await opaqueFast.call;
  expect(opaqueAnswer.usageModelKey).toBe('kimi-for-coding-highspeed');
  if (opaqueAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  expect(await Array.fromAsync(opaqueFast.host.read(opaqueAnswer.outcome.stream))).toHaveLength(2);
  opaqueFast.host.discard(opaqueFast.call);
  opaqueFast.host.close();
  await Promise.all(opaqueFast.background);
});

test('fast-only and standard-only lane mismatches return local 400 before dialing and detach no probes', async () => {
  let probeCalls = 0;
  const pipelines = createKimiCodePipelines({ refreshProbes: async () => { probeCalls++; } });
  const fastOnly = await catalogFacts('kimi-k2.7-code');
  const standardOnly = await catalogFacts('kimi-k3');

  const checks = [
    runPipeline(pipelines.openaiChatCompletions, { ...fastOnly, payload: { model: fastOnly.model.id, messages: [], service_tier: 'standard' } }, unexpectedDial),
    runPipeline(pipelines.openaiResponses, { ...fastOnly, payload: { model: fastOnly.model.id, input: [], service_tier: 'standard' } }, unexpectedDial),
    runPipeline(pipelines.anthropicMessages, { ...fastOnly, payload: { model: fastOnly.model.id, messages: [], max_tokens: 64, speed: 'standard' } }, unexpectedDial),
    runPipeline(pipelines.anthropicMessages, { ...standardOnly, payload: { model: standardOnly.model.id, messages: [], max_tokens: 64, speed: 'fast' } }, unexpectedDial),
    runPipeline(pipelines.anthropicMessagesCountTokens, { ...standardOnly, payload: { model: standardOnly.model.id, messages: [], speed: 'fast' } }, unexpectedDial),
  ];

  for (const check of checks) {
    const answer = await check.call;
    expect(answer).toMatchObject({ http: { status: 400, body: null }, outcome: { kind: 'error', source: 'local' } });
    expect(answer).not.toHaveProperty('usageModelKey');
    expect(check.background).toHaveLength(0);
    check.host.discard(check.call);
    check.host.close();
  }
  expect(probeCalls).toBe(0);
});

test('Messages count_tokens returns bounded input_tokens, omits usageModelKey even on fast lane, and detaches no probes', async () => {
  let probeCalls = 0;
  const pipelines = createKimiCodePipelines({ refreshProbes: async () => { probeCalls++; } });
  const { host, call, background } = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async (url, init) => {
    expect(url).toBe('https://api.kimi.ai/coding/v1/messages/count_tokens');
    expect(decodeJsonBody(init)).toEqual({ model: 'native-fast', messages: [] });
    return Response.json({ input_tokens: 9, extension: true }, { headers: { 'x-upstream': 'kept' } });
  });
  const answer = await call;
  expect(answer).toMatchObject({
    http: { status: 200, headers: [['content-type', 'application/json'], ['x-upstream', 'kept']], body: null },
    outcome: { kind: 'result', result: { input_tokens: 9, extension: true } },
  });
  expect(answer).not.toHaveProperty('usageModelKey');
  expect(background).toHaveLength(0);
  expect(probeCalls).toBe(0);
  host.discard(call);
  host.close();
});

test('Messages count_tokens enforces strict input_tokens without total_tokens fallback and handles 204/205', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  for (const invalidBody of [{ total_tokens: 9 }, { input_tokens: -1 }]) {
    const { host, call } = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async () => Response.json(invalidBody));
    const answer = await call;
    expect(answer).toMatchObject({
      http: { status: 502, statusText: 'Bad Gateway', body: null },
      outcome: { kind: 'error', source: 'upstream', error: { type: 'error', error: { message: expect.stringContaining('non-negative integer') } } },
    });
    expect(answer).not.toHaveProperty('usageModelKey');
    host.discard(call);
    host.close();
  }

  for (const status of [204, 205]) {
    const { host, call } = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async () => new Response(null, { status }));
    const answer = await call;
    expect(answer).toMatchObject({
      http: { status, body: null },
      outcome: { kind: 'result', result: null },
    });
    expect(answer).not.toHaveProperty('usageModelKey');
    host.discard(call);
    host.close();
  }
});

test.each([
  [200, MAX_KIMI_CODE_COUNT_TOKENS_BODY_BYTES],
  [429, MAX_KIMI_CODE_ERROR_BODY_BYTES],
])('count_tokens rejects a %i response over its body bound', async (status, bound) => {
  const pipelines = createKimiCodePipelines(noProbes);
  const { host, call, background } = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async () => new Response(new Uint8Array(bound + 1), { status }));
  await expect(call).rejects.toThrow(`Upstream response body exceeds ${bound} bytes`);
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('preserves HTTP error heads, renders plain bodies in protocol envelope, and omits usageModelKey on count_tokens errors', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const headerLines: [string, string][] = [['x-upstream', 'one'], ['x-upstream', 'two']];
  const jsonError = { error: { type: 'vendor_limit', message: 'denied' } };
  const json = runPipeline(pipelines.openaiChatCompletions, chatRequest, async () =>
    Object.assign(Response.json(jsonError, { status: 403, statusText: 'Denied' }), { headerLines }));
  await expect(json.call).resolves.toEqual({
    http: { status: 403, statusText: 'Denied', headers: headerLines, body: null, startedAt: expect.any(Number) },
    outcome: { kind: 'error', source: 'upstream', error: jsonError },
    usageModelKey: 'native-fast',
  });
  json.host.discard(json.call);
  json.host.close();
  await Promise.all(json.background);

  const plain = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async () => new Response('count rejected', { status: 400 }));
  const plainAnswer = await plain.call;
  expect(plainAnswer).toMatchObject({
    http: { status: 400, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { type: 'error', error: { type: 'invalid_request_error', message: 'count rejected' } } },
  });
  expect(plainAnswer).not.toHaveProperty('usageModelKey');
  plain.host.discard(plain.call);
  plain.host.close();
});

test('consumes pre-head transport and abort errors while keeping fetch panics by identity', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const outage = runPipeline(pipelines.openaiChatCompletions, chatRequest, async () => {
    throw new HttpTransportError(new Error('dial refused'));
  });
  await expect(outage.call).resolves.toEqual({
    http: null,
    usageModelKey: 'native-fast',
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          type: 'api_error',
          message: 'dial refused',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: expect.any(String),
            cause: { name: 'Error', message: 'dial refused', stack: expect.any(String) },
          },
        },
      },
    },
  });
  expect(outage.background).toHaveLength(0);
  outage.host.discard(outage.call);
  outage.host.close();

  const countOutage = runPipeline(pipelines.anthropicMessagesCountTokens, countRequest, async () => {
    throw new HttpTransportError(new Error('dial refused'));
  });
  const countOutageAnswer = await countOutage.call;
  expect(countOutageAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'upstream' } });
  expect(countOutageAnswer).not.toHaveProperty('usageModelKey');
  countOutage.host.discard(countOutage.call);
  countOutage.host.close();

  const signal = AbortSignal.abort(new Error('client disconnected'));
  const cancelled = runPipeline(pipelines.openaiChatCompletions, chatRequest, unexpectedDial, { signal });
  await expect(cancelled.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } } },
  });
  cancelled.host.discard(cancelled.call);
  cancelled.host.close();

  const panic = new TypeError('fetch defect');
  const failed = runPipeline(pipelines.openaiChatCompletions, chatRequest, async () => { throw panic; });
  await expect(failed.call).rejects.toBe(panic);
  failed.host.discard(failed.call);
  failed.host.close();
});

test('an SSE protocol Err reaches native done while the HTTP source drains', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode('data: {broken}\n\n'));
    },
  });
  const { host, call, background } = runPipeline(
    pipelines.openaiChatCompletions,
    chatRequest,
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  const cursor = host.read(answer.outcome.stream);
  try {
    expect(await cursor.next()).toMatchObject({ done: false, value: { ok: false, error: { kind: 'protocol' } } });
    expect(await cursor.next()).toEqual({ done: true, value: undefined });
  } finally {
    source.close();
  }
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('preserves post-head stream transport errors and propagates body panics by identity', async () => {
  const pipelines = createKimiCodePipelines(noProbes);
  const transport = new HttpTransportError(new Error('connection reset mid-stream'));
  const panic = new TypeError('unexpected stream bug');
  for (const cause of [transport, panic]) {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(cause); } });
    const { host, call, background } = runPipeline(
      pipelines.openaiChatCompletions,
      chatRequest,
      async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const answer = await call;
    expect(answer.http).toMatchObject({ status: 200, body: null });
    if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
    const cursor = host.read(answer.outcome.stream);
    if (cause === panic) {
      await expect(cursor.next()).rejects.toBe(panic);
    } else {
      const failed = await cursor.next();
      if (failed.done || failed.value.ok) throw new Error('Expected a transport error');
      expect(failed.value.error.kind).toBe('transport');
      expect(failed.value.error.cause).toBe(transport);
      expect(await cursor.next()).toEqual({ done: true, value: undefined });
    }
    host.discard(call);
    host.close();
    await Promise.all(background);
  }
});

test('a detached forced probe settles independently after delivery and retains its original failure', async () => {
  const probe = Promise.withResolvers<void>();
  const failure = new Error('quota endpoint failed');
  const observed: unknown[] = [];
  const controller = new AbortController();
  const pipelines = createKimiCodePipelines({
    refreshProbes(id, currentConfig, _fetcher, forceUsage) {
      observed.push({ id, config: currentConfig, forceUsage });
      return probe.promise;
    },
  });
  const { host, call, background } = runPipeline(
    pipelines.openaiChatCompletions,
    chatRequest,
    async () => new Response('rate limited', { status: 429 }),
    { signal: controller.signal },
  );
  await expect(call).resolves.toMatchObject({
    http: { status: 429 },
    outcome: { kind: 'error', source: 'upstream' },
  });
  host.discard(call);
  host.close();
  await Promise.resolve();
  expect(observed).toEqual([{ id: upstream.id, config: { ...config, region: 'overseas' }, forceUsage: true }]);
  expect(background).toHaveLength(1);
  controller.abort(new Error('client finished'));
  probe.reject(failure);
  await expect(background[0]).rejects.toBe(failure);
});
