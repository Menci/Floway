import { expect, test } from 'vitest';

import { projectAzureModels } from '../../src/index.ts';
import { dialAzureAnthropicMessages } from '../../src/pipelines/chat/anthropic-messages/stages/dial.ts';
import {
  azureHeaders,
  MAX_AZURE_ERROR_BODY_BYTES,
  MAX_AZURE_RESULT_BODY_BYTES,
} from '../../src/pipelines/common/lib/http.ts';
import { dialAzureOpenAIEmbeddings } from '../../src/pipelines/embedding/openai-embeddings/stages/dial.ts';
import { azurePipelines } from '../../src/pipelines/index.ts';
import {
  HttpTransportError,
  type FetchInit,
  type Fetcher,
  type HttpHeaderLines,
  type HttpHeaders,
  type HttpResponseFact,
} from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesTool } from '@floway-dev/protocols/openai-responses';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  upstreamFactsFor,
  type UpstreamEntryFacts,
  type UpstreamModelConfig,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const record = (endpoint = 'https://example.openai.azure.com'): UpstreamRecord => ({
  id: 'up_azure',
  name: 'Azure Resource',
  kind: 'azure',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-05-21T00:00:00.000Z',
  updatedAt: '2026-05-21T00:00:00.000Z',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: { endpoint, apiKey: 'azure-key' },
});

const chatModel: UpstreamModelConfig = {
  kind: 'chat',
  upstreamModelId: 'private-deployment',
  publicModelId: 'public-model',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
  limits: { max_context_window_tokens: 128000 },
};

const base = (upstream = record(), headers: HttpHeaders = [], config = chatModel) => ({
  upstream: toUpstreamSnapshot(upstream),
  model: toUpstreamModelSnapshot(projectAzureModels(upstream, [config])[0]!),
  'http.headers': headers,
});

const runPipeline = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op>,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  signal = new AbortController().signal,
) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal,
    waitUntil: work => { background.push(work); },
  });
  const services = {
    fetcher: async (upstream: UpstreamSnapshot) => {
      expect(upstream.id).toBe('up_azure');
      return fetcher;
    },
  };
  const call = host.run(asEntry(pipeline), facts, { services });
  const close = async () => {
    host.discard(call);
    host.close();
    await Promise.all(background);
  };
  return { host, call, background, close };
};

const wireResponse = ({ body, headers }: FetchInit): Response => {
  if (!(body instanceof Uint8Array)) throw new Error('Expected Uint8Array Azure request body');
  return new Response(new Uint8Array(body), headers === undefined ? undefined : { headers });
};

const sse = (body: string): Response => new Response(body, { headers: { 'content-type': 'text/event-stream' } });

test('azureHeaders wraps api-key and x-api-key credentials as secrets without leaking raw values', () => {
  const openaiHeaders = azureHeaders([], 'azure-key', 'application/json', 'openai');
  expect(JSON.stringify(openaiHeaders)).toContain('[secret]');
  expect(JSON.stringify(openaiHeaders)).not.toContain('azure-key');

  const anthropicHeaders = azureHeaders([['anthropic-beta', 'one']], 'azure-key', 'application/json', 'anthropic');
  expect(JSON.stringify(anthropicHeaders)).toContain('[secret]');
  expect(JSON.stringify(anthropicHeaders)).not.toContain('azure-key');
  expect(anthropicHeaders).toContainEqual(['anthropic-version', '2023-06-01']);
  expect(anthropicHeaders).toContainEqual(['anthropic-beta', 'one']);
});

test('dial stage consumes payload before httpTerminal and preserves response canary', async () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(space);
  let sawPayloadAtTerminal = false;
  let sawBodyType: string | undefined;

  const inspectTerminal = space.defineStage({
    name: 'test.inspect-terminal',
    through: {
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
          upstream: required<UpstreamSnapshot>(),
        },
        provides: {},
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      sawPayloadAtTerminal = Object.hasOwn(facts, 'payload');
      sawBodyType = facts['http.body'] instanceof Uint8Array ? 'Uint8Array' : typeof facts['http.body'];
      return await scope.next(facts);
    },
  });

  const entry = asEntry(canary.space.compose('test.azure-dial-contract', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [canary.assert, dialAzureOpenAIEmbeddings, inspectTerminal, canary.inject],
    ending: httpTerminal,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    entry,
    { ...base(), payload: { model: 'public-model', input: 'hello' } },
    { services: createTestUpstreamServices(async () => Response.json({ object: 'list', data: [] })) },
  );
  await expect(call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: { object: 'list', data: [] } },
  });
  host.discard(call);

  // Pre-head transport error branch also preserves response canary.
  const errCall = host.run(
    entry,
    { ...base(), payload: { model: 'public-model', input: 'hello' } },
    { services: createTestUpstreamServices(async () => { throw new HttpTransportError(new Error('dial failed')); }) },
  );
  await expect(errCall).resolves.toMatchObject({
    http: null,
    outcome: { kind: 'error', source: 'upstream' },
  });
  host.discard(errCall);

  // Streaming dial stage also preserves response canary.
  const streamSpace = upstreamFactsFor<'anthropicMessages'>();
  const streamCanary = createResponseCanary(streamSpace);
  const streamEntry = asEntry(streamCanary.space.compose('test.azure-stream-dial-contract', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'anthropicMessages'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [streamCanary.assert, dialAzureAnthropicMessages, streamCanary.inject],
    ending: httpTerminal,
  }));
  const streamCall = host.run(
    streamEntry,
    { ...base(), payload: { model: 'public-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } },
    { services: createTestUpstreamServices(async () => sse('event: message_stop\ndata: {"type":"message_stop"}\n\n')) },
  );
  const streamAnswer = await streamCall;
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected Anthropic stream');
  expect(await Array.fromAsync(host.read(streamAnswer.outcome.stream))).toEqual([{ ok: true, value: { type: 'message_stop' } }]);
  host.discard(streamCall);

  host.close();

  expect(sawPayloadAtTerminal).toBe(false);
  expect(sawBodyType).toBe('Uint8Array');
});

test('Azure Chat Completions normalizes DeepSeek/Kimi/Qwen/Mistral requests and streams through EOF', async () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = { role: 'assistant', content: 'hello', reasoning_text: 'because' };
  const deepseekRun = runPipeline(
    azurePipelines.openaiChatCompletions!,
    {
      ...base({ ...record(), flagOverrides: { 'vendor-deepseek': true, 'vendor-kimi': true } }, [['authorization', 'client-key'], ['x-trace-id', 'trace']]),
      payload: { model: 'public-model', messages: [assistant], reasoning_effort: 'none' },
    },
    async (url, init) => {
      expect(url).toBe('https://example.openai.azure.com/openai/v1/chat/completions');
      expect(init.method).toBe('POST');
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({ 'api-key': 'azure-key', 'content-type': 'application/json' });
      expect(await wireResponse(init).json()).toEqual({
        model: 'private-deployment',
        stream: true,
        thinking: { type: 'disabled' },
        messages: [{ role: 'assistant', content: 'hello', reasoning_content: 'because' }],
      });
      return sse('data: {"choices":[{"index":0,"delta":{"reasoning_content":"think"}}],"usage":{"cached_tokens":5,"prompt_cache_hit_tokens":6,"prompt_cache_miss_tokens":1}}\n\n');
    },
  );
  const { http, outcome } = await deepseekRun.call;
  expect(http).toMatchObject({ status: 200, body: null });
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Chat Completions stream');
  const cursor = deepseekRun.host.read(outcome.stream);
  await expect(cursor.next()).resolves.toEqual({
    done: false,
    value: { ok: true, value: { choices: [{ index: 0, delta: { reasoning_text: 'think' } }], usage: { prompt_tokens_details: { cached_tokens: 6 } } } },
  });
  await expect(cursor.next()).resolves.toEqual({ done: true, value: undefined });
  await deepseekRun.close();
  expect(assistant.reasoning_text).toBe('because');

  const mistralRun = runPipeline(
    azurePipelines.openaiChatCompletions!,
    {
      ...base({ ...record(), flagOverrides: { 'vendor-mistral': true } }),
      payload: {
        model: 'public-model',
        max_completion_tokens: 19,
        user: 'private-user',
        messages: [{ role: 'assistant', content: 'hello', refusal: 'unused' }],
        stream_options: { include_usage: true, continuous_usage_stats: true },
      },
    },
    async (_url, init) => {
      expect(await wireResponse(init).json()).toEqual({
        model: 'private-deployment',
        stream: true,
        max_tokens: 19,
        messages: [{ role: 'assistant', content: 'hello' }],
        stream_options: { include_usage: true },
      });
      return sse('data: [DONE]\n\n');
    },
  );
  const mistralAnswer = await mistralRun.call;
  if (mistralAnswer.outcome.kind !== 'stream') throw new Error('Expected Azure Chat Completions stream');
  expect(await Array.fromAsync(mistralRun.host.read(mistralAnswer.outcome.stream))).toEqual([]);
  await mistralRun.close();
});

test('Azure Chat Completions vendor stream normalization forwards a post-head transport error followed by native done', async () => {
  const failure = new HttpTransportError(new Error('read failed'));
  const body = new ReadableStream<Uint8Array>({ start: controller => { controller.error(failure); } });
  const run = runPipeline(
    azurePipelines.openaiChatCompletions!,
    {
      ...base({ ...record(), flagOverrides: { 'vendor-kimi': true } }),
      payload: { model: 'public-model', messages: [] },
    },
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const { http, outcome } = await run.call;
  expect(http).toMatchObject({ status: 200, body: null });
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Chat Completions stream');
  const cursor = run.host.read(outcome.stream);
  const failed = await cursor.next();
  if (failed.done || failed.value.ok) throw new Error('Expected Azure transport failure');
  expect(failed.value.error.kind).toBe('transport');
  expect(failed.value.error.cause).toBe(failure);
  await expect(cursor.next()).resolves.toEqual({ done: true, value: undefined });
  await run.close();
});

const namespace: OpenAIResponsesTool = { type: 'namespace', name: 'functions', description: '', tools: [] };
const filledNamespace = { ...namespace, description: 'Tools in the functions namespace.' };

test.each([
  'https://example.services.ai.azure.com/api/projects/demo',
  'https://example.services.ai.azure.com/api/projects/demo/openai/v1',
])('Azure Responses fills namespaces and emits Qwen thinking options for %s', async endpoint => {
  const completed = { type: 'response.completed', response: { id: 'resp_1', object: 'response', status: 'completed', created_at: 1, output: [] } };
  const run = runPipeline(
    azurePipelines.openaiResponses!,
    {
      ...base({ ...record(endpoint), flagOverrides: { 'vendor-qwen': true } }),
      payload: {
        model: 'public-model',
        reasoning: { effort: 'none' },
        tools: [namespace],
        input: [{ type: 'additional_tools', role: 'developer', tools: [namespace] }],
      },
    },
    async (url, init) => {
      expect(url).toBe('https://example.services.ai.azure.com/api/projects/demo/openai/v1/responses');
      expect(await wireResponse(init).json()).toEqual({
        model: 'private-deployment',
        stream: true,
        tools: [filledNamespace],
        enable_thinking: false,
        input: [{ type: 'additional_tools', role: 'developer', tools: [filledNamespace] }],
      });
      return sse(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
    },
  );
  const { outcome } = await run.call;
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Responses stream');
  expect((await Array.fromAsync(run.host.read(outcome.stream))).at(-1)).toMatchObject({ ok: true, value: completed });
  await run.close();
  expect(namespace.description).toBe('');
});

test('Azure Responses Compact projects compact fields, fills namespaces, and preserves upstream errors', async () => {
  const result = { id: 'cmp_1', object: 'response.compaction', output: [] };
  const okRun = runPipeline(
    azurePipelines.openaiResponsesCompact!,
    {
      ...base(),
      payload: {
        model: 'public-model',
        store: false,
        prompt_cache_options: null,
        input: [{ type: 'additional_tools', role: 'developer', tools: [namespace] }],
      },
    },
    async (url, init) => {
      expect(url).toBe('https://example.openai.azure.com/openai/v1/responses/compact');
      expect(await wireResponse(init).json()).toEqual({
        model: 'private-deployment',
        prompt_cache_options: null,
        input: [{ type: 'additional_tools', role: 'developer', tools: [filledNamespace] }],
      });
      return Response.json(result);
    },
  );
  await expect(okRun.call).resolves.toMatchObject({ outcome: { kind: 'result', result } });
  await okRun.close();

  const error = { error: 'upstream rejected the request' };
  const errRun = runPipeline(
    azurePipelines.openaiResponsesCompact!,
    { ...base(), payload: { model: 'public-model', input: [] } },
    async () => Response.json(error, { status: 418, headers: { 'x-upstream-error': 'compact' } }),
  );
  await expect(errRun.call).resolves.toMatchObject({
    http: { status: 418, headers: [['content-type', 'application/json'], ['x-upstream-error', 'compact']], body: null },
    outcome: { kind: 'error', source: 'upstream', error },
  });
  await errRun.close();
});

test.each([
  'https://example.openai.azure.com/openai/v1',
  'https://example.services.ai.azure.com/api/projects/demo/openai/v1',
  'https://example.services.ai.azure.com/anthropic/v1',
])('Azure Anthropic operations use the resource host and preserve beta headers for %s', async endpoint => {
  const shared = base(record(endpoint), [
    ['Anthropic-Beta', 'one'],
    ['anthropic-beta', 'two'],
    ['anthropic-version', 'client-version'],
    ['x-api-key', 'client-key'],
  ]);
  const payload = { model: 'public-model', messages: [{ role: 'user' as const, content: 'hello' }] };
  const fetcher: Fetcher = async (url, init) => {
    const count = url.endsWith('/count_tokens');
    expect(url).toBe(`https://example.services.ai.azure.com/anthropic/v1/messages${count ? '/count_tokens' : ''}`);
    const headers = new Headers(init.headers);
    expect(Object.fromEntries(headers)).toEqual({
      'anthropic-beta': 'one, two',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      'x-api-key': 'azure-key',
    });
    expect(await wireResponse(init).json()).toEqual({
      ...payload,
      model: 'private-deployment',
      ...(!count && { max_tokens: 16, stream: true }),
    });
    return count ? Response.json({ input_tokens: 3 }) : sse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  };

  const generate = runPipeline(azurePipelines.anthropicMessages!, { ...shared, payload: { ...payload, max_tokens: 16 } }, fetcher);
  const { outcome } = await generate.call;
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Anthropic Messages stream');
  expect(await Array.fromAsync(generate.host.read(outcome.stream))).toEqual([{ ok: true, value: { type: 'message_stop' } }]);
  await generate.close();

  const count = runPipeline(azurePipelines.anthropicMessagesCountTokens!, { ...shared, payload }, fetcher);
  const countAnswer = await count.call;
  expect(countAnswer).toMatchObject({ outcome: { kind: 'result', result: { input_tokens: 3 } } });
  if (countAnswer.outcome.kind !== 'result' || countAnswer.outcome.result === null) throw new Error('Expected count_tokens result');
  expect(Object.hasOwn(countAnswer.outcome.result, 'total_tokens')).toBe(false);
  await count.close();
});

test('Azure Anthropic Count Tokens enforces input_tokens consistently and handles 204/205 no-content', async () => {
  const payload = { model: 'public-model', messages: [] };

  for (const status of [204, 205] as const) {
    const noContent = runPipeline(
      azurePipelines.anthropicMessagesCountTokens!,
      { ...base(), payload },
      async () => new Response(null, { status }),
    );
    await expect(noContent.call).resolves.toMatchObject({
      http: { status, body: null },
      outcome: { kind: 'result', result: null },
    });
    await noContent.close();
  }

  for (const invalidBody of [{ total_tokens: 7 }, { input_tokens: -1 }, { input_tokens: 1.5 }]) {
    const invalid = runPipeline(
      azurePipelines.anthropicMessagesCountTokens!,
      { ...base(), payload },
      async () => Response.json(invalidBody),
    );
    await expect(invalid.call).resolves.toMatchObject({
      http: { status: 502, statusText: 'Bad Gateway', body: null },
      outcome: { kind: 'error', source: 'upstream', error: { type: 'error', error: { type: 'api_error' } } },
    });
    await invalid.close();
  }
});

test('Azure Completions decides stream vs result strictly from payload.stream', async () => {
  const payload = { model: 'public-model', prompt: 'example' };
  const result = {
    id: 'output',
    object: 'text_completion',
    created: 1,
    model: 'private-deployment',
    choices: [{ index: 0, text: 'result', finish_reason: 'stop' }],
  };
  const fetcher: Fetcher = async (url, init) => {
    expect(url).toBe('https://example.openai.azure.com/openai/v1/completions');
    const body = await wireResponse(init).json();
    expect(body).toMatchObject({ model: 'private-deployment', prompt: 'example' });
    return body.stream === true ? sse(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`) : Response.json(result);
  };

  const scalar = runPipeline(azurePipelines.openaiCompletions!, { ...base(), payload }, fetcher);
  await expect(scalar.call).resolves.toMatchObject({ outcome: { kind: 'result', result } });
  await scalar.close();

  const streamed = runPipeline(azurePipelines.openaiCompletions!, { ...base(), payload: { ...payload, stream: true } }, fetcher);
  const { outcome } = await streamed.call;
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Completions stream');
  expect(await Array.fromAsync(streamed.host.read(outcome.stream))).toEqual([{ ok: true, value: result }]);
  await streamed.close();

  // Requested stream: true receiving JSON 200 fails with 502 instead of falling back to result.
  const wrongStream = runPipeline(
    azurePipelines.openaiCompletions!,
    { ...base(), payload: { ...payload, stream: true } },
    async () => Response.json(result),
  );
  await expect(wrongStream.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await wrongStream.close();

  // Requested stream omitted receiving SSE 200 fails JSON decoding instead of sniffing SSE.
  const wrongScalar = runPipeline(
    azurePipelines.openaiCompletions!,
    { ...base(), payload },
    async () => sse(`data: ${JSON.stringify(result)}\n\n`),
  );
  await expect(wrongScalar.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await wrongScalar.close();
});

test('Azure Images Generations & Edits use preview routes and decide stream vs result strictly from request stream flag', async () => {
  const generation = { type: 'image_generation.completed', b64_json: 'image' };
  const genStream = runPipeline(
    azurePipelines.openaiImagesGenerations!,
    { ...base(), payload: { model: 'public-model', prompt: 'a sky', stream: true } },
    async (url, init) => {
      expect(url).toBe('https://example.openai.azure.com/openai/v1/images/generations?api-version=preview');
      expect(await wireResponse(init).json()).toEqual({ model: 'private-deployment', prompt: 'a sky', stream: true });
      return sse(`data: ${JSON.stringify(generation)}\n\n`);
    },
  );
  const genStreamAnswer = await genStream.call;
  if (genStreamAnswer.outcome.kind !== 'stream') throw new Error('Expected Azure Images Generations stream');
  expect(await Array.fromAsync(genStream.host.read(genStreamAnswer.outcome.stream))).toEqual([{ ok: true, value: { data: generation } }]);
  await genStream.close();

  // Non-streaming generation receiving SSE 200 must NOT be sniffed as a stream.
  const genNoSniff = runPipeline(
    azurePipelines.openaiImagesGenerations!,
    { ...base(), payload: { model: 'public-model', prompt: 'a sky' } },
    async () => sse(`data: ${JSON.stringify(generation)}\n\n`),
  );
  await expect(genNoSniff.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await genNoSniff.close();

  // Streaming generation receiving JSON 200 fails with 502.
  const genMismatch = runPipeline(
    azurePipelines.openaiImagesGenerations!,
    { ...base(), payload: { model: 'public-model', prompt: 'a sky', stream: true } },
    async () => Response.json({ data: [{ b64_json: 'image' }] }),
  );
  await expect(genMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await genMismatch.close();

  // Multipart edit (scalar)
  const bytes = new Uint8Array([1, 2, 3]);
  const editResult = { data: [{ b64_json: 'image' }] };
  const editScalar = runPipeline(
    azurePipelines.openaiImagesEdits!,
    {
      ...base(),
      payload: {
        parameters: { prompt: 'replace sky' },
        images: [{ type: 'upload', file: { name: 'photo.png', mediaType: 'image/png', bytes } }],
      },
    },
    async (url, init) => {
      expect(url).toBe('https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
      const form = await wireResponse(init).formData();
      expect(form.get('model')).toBe('private-deployment');
      expect(form.get('prompt')).toBe('replace sky');
      const file = form.get('image');
      if (!(file instanceof File)) throw new Error('Expected uploaded image');
      expect(file).toMatchObject({ name: 'photo.png', type: 'image/png' });
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
      return Response.json(editResult);
    },
  );
  await expect(editScalar.call).resolves.toMatchObject({ outcome: { kind: 'result', result: editResult } });
  await editScalar.close();

  // Streaming edit via multipart string 'true' and JSON boolean true
  for (const streamFlag of ['true', true] as const) {
    const editStream = runPipeline(
      azurePipelines.openaiImagesEdits!,
      {
        ...base(),
        payload: {
          parameters: { prompt: 'replace sky', stream: streamFlag },
          images: [{ type: 'reference', reference: { image_url: 'https://example.test/photo.png' } }],
        },
      },
      async () => sse(`data: ${JSON.stringify(generation)}\n\n`),
    );
    const answer = await editStream.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Azure Images Edits stream');
    expect(await Array.fromAsync(editStream.host.read(answer.outcome.stream))).toEqual([{ ok: true, value: { data: generation } }]);
    await editStream.close();
  }

  // Non-streaming edit receiving SSE 200 must NOT be sniffed as stream.
  const editNoSniff = runPipeline(
    azurePipelines.openaiImagesEdits!,
    {
      ...base(),
      payload: {
        parameters: { prompt: 'replace sky' },
        images: [{ type: 'reference', reference: { image_url: 'https://example.test/photo.png' } }],
      },
    },
    async () => sse(`data: ${JSON.stringify(generation)}\n\n`),
  );
  await expect(editNoSniff.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await editNoSniff.close();
});

test.each([
  'https://example.openai.azure.com/',
  'https://example.openai.azure.com/openai/v1/',
  'https://example.services.ai.azure.com/',
  'https://example.services.ai.azure.com/api/projects/demo/',
  'https://example.services.ai.azure.com/api/projects/demo/openai/v1',
  'https://example.services.ai.azure.com/anthropic',
  'https://example.services.ai.azure.com/anthropic/v1',
  'https://example.services.ai.azure.com/anthropic/v1/messages',
])('Azure Audio Transcriptions omits model field and uses resource-scoped deployment for %s', async endpoint => {
  const bytes = new Uint8Array([1, 2, 3]);
  const response = '{ "text": "hello", "duration": 1.00 }\n';
  const run = runPipeline(
    azurePipelines.openaiAudioTranscriptions!,
    {
      ...base(record(endpoint), [], { ...chatModel, upstreamModelId: 'private deployment/variant' }),
      payload: {
        entries: [
          { name: 'model', value: 'public-model' },
          { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes } },
          { name: 'timestamp_granularities[]', value: 'word' },
          { name: 'timestamp_granularities[]', value: 'segment' },
        ],
      },
    },
    async (url, init) => {
      expect(url).toBe(`${new URL(endpoint).origin}/openai/deployments/private%20deployment%2Fvariant/audio/transcriptions?api-version=2025-04-01-preview`);
      const form = await wireResponse(init).formData();
      expect(form.has('model')).toBe(false);
      expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
      const file = form.get('file');
      if (!(file instanceof File)) throw new Error('Expected audio file');
      expect(file).toMatchObject({ name: 'clip.wav', type: 'audio/wav' });
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
      return new Response(response, { headers: { 'content-type': 'application/json' } });
    },
  );
  await expect(run.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode(response) },
  });
  await run.close();
});

test('Azure Audio Transcriptions decides stream vs result strictly from entries stream field', async () => {
  const event = { type: 'transcript.text.done', text: 'hello' };
  const sseBody = `event: transcript.text.done\ndata: ${JSON.stringify(event)}\n\n`;

  const streamed = runPipeline(
    azurePipelines.openaiAudioTranscriptions!,
    { ...base(), payload: { entries: [{ name: 'stream', value: 'true' }] } },
    async () => sse(sseBody),
  );
  const { outcome } = await streamed.call;
  if (outcome.kind !== 'stream') throw new Error('Expected Azure Audio Transcriptions stream');
  expect(await Array.fromAsync(streamed.host.read(outcome.stream))).toEqual([
    { ok: true, value: { data: event, eventName: 'transcript.text.done' } },
  ]);
  await streamed.close();

  // Requested stream: 'true' receiving JSON 200 fails with 502 instead of falling back to scalar.
  const streamMismatch = runPipeline(
    azurePipelines.openaiAudioTranscriptions!,
    { ...base(), payload: { entries: [{ name: 'stream', value: 'true' }] } },
    async () => Response.json({ text: 'hello' }),
  );
  await expect(streamMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  await streamMismatch.close();

  // Without stream: 'true', an SSE response is NOT sniffed as stream — stays scalar bytes.
  const noSniff = runPipeline(
    azurePipelines.openaiAudioTranscriptions!,
    { ...base(), payload: { entries: [] } },
    async () => sse(sseBody),
  );
  await expect(noSniff.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode(sseBody) },
  });
  await noSniff.close();
});

const decisionBase = base(record('https://example.services.ai.azure.com/api/projects/demo'), [], {
  kind: 'decision',
  upstreamModelId: 'private-deployment',
  endpoints: { decision: {} },
});
const decisionRequest = parseDecisionRequest('typesafe-systemone', {
  model: 'public-model',
  state: 'input',
  questions: { ok: { type: 'noul', criteria: { true: 'Yes' } } },
}).request;

test('Azure Decision targets resource-scoped System One, preserves raw bytes, and rejects missing or non-System-One targets', async () => {
  const response = '{ "answers": { "ok": { "type": "noul", "noul": 0.90 } }, "extension": "kept" }';
  const nativeRun = runPipeline(
    azurePipelines.decision!,
    { ...decisionBase, payload: decisionRequest },
    async (url, init) => {
      expect(url).toBe('https://example.services.ai.azure.com/providers/microsoft/v1/systemone');
      expect(new Headers(init.headers).get('api-key')).toBe('azure-key');
      expect(await wireResponse(init).json()).toMatchObject({ model: 'private-deployment' });
      return new Response(response, { headers: { 'content-type': 'application/json' } });
    },
  );
  await expect(nativeRun.call).resolves.toMatchObject({
    outcome: { kind: 'result', result: new TextEncoder().encode(response) },
  });
  await nativeRun.close();

  const { raw: _raw, ...canonical } = decisionRequest;
  const crossDialectBody = '{ "answers": { "ok": { "type": "noul", "noul": "0.90" } }, "usage": { "input_tokens": 37 } }';
  const crossDialect = runPipeline(
    azurePipelines.decision!,
    { ...decisionBase, payload: { ...canonical, sourceProtocol: 'openai-decisions', raw: {} } },
    async () => new Response(crossDialectBody, { status: 201, headers: { 'content-type': 'application/json' } }),
  );
  await expect(crossDialect.call).resolves.toMatchObject({
    http: { status: 201, body: null, headers: [['content-type', 'application/json']] },
    outcome: { kind: 'result', result: new TextEncoder().encode(crossDialectBody) },
  });
  await crossDialect.close();

  const missingTarget = runPipeline(
    azurePipelines.decision!,
    { ...base(), payload: decisionRequest },
    async () => new Response('{}'),
  );
  await expect(missingTarget.call).rejects.toThrow('Decision model public-model has no outbound target');
  await missingTarget.close();

  const wrongProtocol = runPipeline(
    azurePipelines.decision!,
    {
      ...decisionBase,
      model: { ...decisionBase.model, decisionTarget: { protocol: 'openai-decisions' } },
      payload: decisionRequest,
    },
    async () => new Response('{}'),
  );
  await expect(wrongProtocol.call).rejects.toThrow(
    'Azure decision model private-deployment requires typesafe-systemone target, got openai-decisions',
  );
  await wrongProtocol.close();
});

const embeddingsRequest: UpstreamEntryFacts<'openaiEmbeddings'> = {
  ...base(),
  payload: { model: 'public-model', input: 'example' },
};

test('Azure Embeddings dials its selected deployment and decodes the JSON result', async () => {
  const result = { object: 'list', data: [] };
  const run = runPipeline(azurePipelines.openaiEmbeddings!, embeddingsRequest, async (url, init) => {
    expect(url).toBe('https://example.openai.azure.com/openai/v1/embeddings');
    expect(await wireResponse(init).json()).toEqual({ model: 'private-deployment', input: 'example' });
    return Response.json(result);
  });
  await expect(run.call).resolves.toMatchObject({ outcome: { kind: 'result', result } });
  await run.close();
});

test('Azure consumes pre-head transport and abort errors and propagates original panics', async () => {
  const transport = runPipeline(azurePipelines.openaiEmbeddings!, embeddingsRequest, async () => {
    throw new HttpTransportError(new Error('connection reset'));
  });
  await expect(transport.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          type: 'server_error',
          message: 'connection reset',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: expect.any(String),
            cause: { name: 'Error', message: 'connection reset', stack: expect.any(String) },
          },
        },
      },
    },
  });
  await transport.close();

  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const aborted = runPipeline(
    azurePipelines.openaiEmbeddings!,
    embeddingsRequest,
    (_url, { signal }) => {
      if (signal == null) throw new Error('Expected Azure request abort signal');
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
        entered.resolve();
      });
    },
    controller.signal,
  );
  await entered.promise;
  controller.abort(new Error('stop'));
  await expect(aborted.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: { error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } },
    },
  });
  await aborted.close();

  const bug = new TypeError('unexpected fetch bug');
  const panicked = runPipeline(azurePipelines.openaiEmbeddings!, embeddingsRequest, async () => { throw bug; });
  await expect(panicked.call).rejects.toBe(bug);
  await panicked.close();
});

test('Azure preserves HTTP error heads and JSON bodies while wrapping plain text in the protocol error envelope', async () => {
  const headerLines: HttpHeaderLines = [['x-upstream', 'a'], ['x-upstream', 'b']];
  const json = runPipeline(
    azurePipelines.openaiEmbeddings!,
    embeddingsRequest,
    async () => Object.assign(
      new Response('{"error":{"code":"rate_limit","message":"slow down"}}', { status: 429, statusText: 'Rate Limited' }),
      { headerLines },
    ),
  );
  const answer = await json.call;
  expect(answer.http).toEqual({ status: 429, statusText: 'Rate Limited', headers: headerLines, startedAt: expect.any(Number), body: null });
  expect(answer.outcome).toEqual({
    kind: 'error',
    source: 'upstream',
    error: { error: { code: 'rate_limit', message: 'slow down' } },
  });
  await json.close();

  const plain = runPipeline(
    azurePipelines.anthropicMessagesCountTokens!,
    { ...base(), payload: { model: 'public-model', messages: [] } },
    async () => new Response('provider rejection', { status: 400 }),
  );
  await expect(plain.call).resolves.toMatchObject({
    http: { status: 400, body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: { type: 'error', error: { type: 'invalid_request_error', message: 'provider rejection' } },
    },
  });
  await plain.close();
});

test.each([
  { status: 200, limit: MAX_AZURE_RESULT_BODY_BYTES },
  { status: 429, limit: MAX_AZURE_ERROR_BODY_BYTES },
])('Azure bounds buffered bodies with status $status to $limit bytes', async ({ status, limit }) => {
  const chunk = new Uint8Array(limit);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(new Uint8Array([0]));
      controller.close();
    },
  });
  const run = runPipeline(azurePipelines.openaiEmbeddings!, embeddingsRequest, async () => new Response(body, { status }));
  await expect(run.call).rejects.toThrow(`Upstream response body exceeds ${limit} bytes`);
  expect(run.background).toHaveLength(1);
  await run.close();
});
