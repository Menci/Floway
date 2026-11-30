import { expect, test, vi } from 'vitest';

import { OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS } from '../../src/account-probe.ts';
import { createOllamaPlugin } from '../../src/index.ts';
import { dialAnthropicMessages } from '../../src/pipelines/chat/anthropic-messages/stages/dial.ts';
import { dialAnthropicMessagesCountTokens } from '../../src/pipelines/chat/anthropic-messages-count-tokens/stages/dial.ts';
import { dialOpenAIChatCompletions } from '../../src/pipelines/chat/openai-chat-completions/stages/dial.ts';
import { dialOpenAICompletions } from '../../src/pipelines/chat/openai-completions/stages/dial.ts';
import { dialOpenAIResponses } from '../../src/pipelines/chat/openai-responses/stages/dial.ts';
import { dialOpenAIResponsesCompact } from '../../src/pipelines/chat/openai-responses-compact/stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../src/pipelines/common/facts.ts';
import { dialDecision } from '../../src/pipelines/decision/decision/stages/dial.ts';
import { dialOpenAIEmbeddings } from '../../src/pipelines/embedding/openai-embeddings/stages/dial.ts';
import { createOllamaPipelines, type OllamaPipelines } from '../../src/pipelines/index.ts';
import { dialOpenAIAudioTranscriptions } from '../../src/pipelines/transcription/openai-audio-transcriptions/stages/dial.ts';
import type { OllamaActiveUsageService } from '../../src/service.ts';
import { OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS } from '../../src/usage-probe.ts';
import { CREDIT_BALANCE, USAGE_TOTALS } from '../usage-fixture.ts';
import { HttpTransportError, type HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts } from '@floway-dev/pipeline';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type Fetcher,
  type UpstreamEntryFacts,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
} from '@floway-dev/upstream';

const config = { baseUrl: 'https://ollama.test/proxy', apiKey: 'ollama-key', cloudUsage: false };
const upstream = stubUpstreamSnapshot({ id: 'ollama-test', kind: 'ollama', name: 'Ollama', config });
const model = stubUpstreamModelSnapshot({
  id: 'public',
  upstreamModelId: 'native:model',
  kind: 'chat',
  limits: {},
  endpoints: { openaiChatCompletions: {} },
  upstreamData: 'native:model',
  enabledFlags: [],
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
});
const inboundHeaders: HttpHeaders = [
  ['authorization', 'Bearer floway-key'],
  ['anthropic-beta', 'test-beta'],
  ['content-type', 'application/json'],
  ['x-extra', 'drop-me'],
];

const noRefresh: OllamaActiveUsageService = {
  async refreshUsage() { throw new Error('Unexpected usage refresh'); },
  async refreshAccount() { throw new Error('Unexpected account refresh'); },
};

const defaultPipelines: OllamaPipelines = createOllamaPipelines(noRefresh);

const decodeBodyText = (body: unknown): string => {
  expect(body).toBeInstanceOf(Uint8Array);
  if (!(body instanceof Uint8Array)) throw new Error('Expected Uint8Array request body');
  return new TextDecoder().decode(body);
};

const runPipeline = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  signal = new AbortController().signal,
) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal,
    waitUntil(work) {
      background.push(work);
      void work.catch(() => {});
    },
  });
  const call = host.run(asEntry(pipeline), facts, { services: createTestUpstreamServices(fetcher) });
  return { host, call, background };
};

const chatRequest: UpstreamEntryFacts<'openaiChatCompletions'> = {
  'http.headers': inboundHeaders,
  upstream,
  model,
  payload: { model: model.id, messages: [], max_completion_tokens: 321 },
};

const embeddingsRequest: UpstreamEntryFacts<'openaiEmbeddings'> = {
  'http.headers': inboundHeaders,
  upstream,
  model,
  payload: { model: model.id, input: 'text' },
};

test('openaiChatCompletions strips inbound headers, renames output cap, streams SSE, and does not mutate input', async () => {
  const { host, call } = runPipeline(defaultPipelines.openaiChatCompletions, chatRequest, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/chat/completions');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      authorization: 'Bearer ollama-key',
      'content-type': 'application/json',
    });
    expect(decodeBodyText(init.body)).toBe('{"model":"native:model","messages":[],"max_tokens":321,"stream":true}');
    return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const answer = await call;
  expect(answer).toMatchObject({ http: { status: 200, body: null } });
  expect(answer).not.toHaveProperty('usageModelKey');
  expect(chatRequest.payload.max_completion_tokens).toBe(321);
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
  const cursor = host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: { choices: [] } } });
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
});

test('openaiChatCompletions applies DeepSeek normalization end-to-end and omits authorization for local daemon', async () => {
  const assistant: OpenAIChatCompletionsAssistantMessageEx = { role: 'assistant', content: null, reasoning_text: 'prior reasoning' };
  const request: UpstreamEntryFacts<'openaiChatCompletions'> = {
    ...chatRequest,
    upstream: stubUpstreamSnapshot({ id: 'local', kind: 'ollama', config: { baseUrl: 'http://127.0.0.1:11434', cloudUsage: false } }),
    model: { ...model, enabledFlags: ['vendor-deepseek'] },
    payload: {
      model: model.id,
      messages: [assistant],
      max_completion_tokens: 321,
      reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 'result', schema: { type: 'object' } } },
    },
  };
  const { host, call } = runPipeline(defaultPipelines.openaiChatCompletions, request, async (url, init) => {
    expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(JSON.parse(decodeBodyText(init.body))).toEqual({
      messages: [{ role: 'assistant', content: null, reasoning_content: 'prior reasoning' }],
      model: 'native:model',
      max_tokens: 321,
      stream: true,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
    });
    const event = {
      choices: [{ index: 0, delta: { reasoning_content: 'output' } }],
      usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 7 },
    };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
  const items = await Array.fromAsync(host.read(answer.outcome.stream));
  expect(items).toEqual([{
    ok: true,
    value: {
      choices: [{ index: 0, delta: { reasoning_text: 'output' } }],
      usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 3 } },
    },
  }]);
  expect(request.payload.reasoning_effort).toBe('none');
  host.discard(call);
  host.close();
});

test('anthropicMessages forwards anthropic-beta, strips other inbound headers, and streams SSE', async () => {
  const request: UpstreamEntryFacts<'anthropicMessages'> = {
    'http.headers': inboundHeaders,
    upstream,
    model,
    payload: { model: 'public', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
  };
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"native:model","stop_reason":null,"stop_sequence":null,"stop_details":null,"container":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n');
  const { host, call } = runPipeline(defaultPipelines.anthropicMessages, request, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/messages');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      'anthropic-beta': 'test-beta',
      authorization: 'Bearer ollama-key',
      'content-type': 'application/json',
    });
    expect(JSON.parse(decodeBodyText(init.body))).toEqual({
      model: 'native:model',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  });
  const answer = await call;
  expect(answer.http).toMatchObject({ status: 200, body: null });
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Anthropic stream');
  const items = await Array.fromAsync(host.read(answer.outcome.stream));
  expect(items.map(item => item.ok ? item.value.type : item.error.kind)).toEqual(['message_start', 'message_stop']);
  host.discard(call);
  host.close();
});

test('anthropicMessagesCountTokens forwards anthropic-beta, does not arm probes, and requires input_tokens', async () => {
  const cloud = stubUpstreamSnapshot({ ...upstream, config: { ...config, cloudUsage: true } });
  const baseRequest: UpstreamEntryFacts<'anthropicMessagesCountTokens'> = {
    'http.headers': inboundHeaders,
    upstream: cloud,
    model,
    payload: { model: 'public', messages: [] },
  };

  // Native input_tokens with raw unknown number preserved.
  const nativeRun = runPipeline(defaultPipelines.anthropicMessagesCountTokens, baseRequest, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/messages/count_tokens');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      'anthropic-beta': 'test-beta',
      authorization: 'Bearer ollama-key',
      'content-type': 'application/json',
    });
    expect(decodeBodyText(init.body)).toBe('{"model":"native:model","messages":[]}');
    return new Response('{"input_tokens":1e1,"vendor_count":2e0}', { headers: { 'content-type': 'application/json' } });
  });
  const nativeAnswer = await nativeRun.call;
  expect(nativeAnswer.outcome).toMatchObject({ kind: 'result', result: { input_tokens: 10 } });
  if (nativeAnswer.outcome.kind !== 'result' || nativeAnswer.outcome.result === null) throw new Error('Expected count result');
  expect(JSON.stringify(nativeAnswer.outcome.result)).toBe('{"input_tokens":10,"vendor_count":2e0}');
  expect(nativeRun.background).toHaveLength(0);
  nativeRun.host.discard(nativeRun.call);
  nativeRun.host.close();

  // A body carrying only total_tokens without input_tokens fails validation with HTTP 502.
  const missingInputRun = runPipeline(defaultPipelines.anthropicMessagesCountTokens, baseRequest, async () =>
    Response.json({ total_tokens: 23, extra: true }));
  await expect(missingInputRun.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { type: 'error' } },
  });
  missingInputRun.host.discard(missingInputRun.call);
  missingInputRun.host.close();

  // Invalid native input_tokens alongside total_tokens also fails with HTTP 502.
  const invalidRun = runPipeline(defaultPipelines.anthropicMessagesCountTokens, baseRequest, async () =>
    Response.json({ input_tokens: null, total_tokens: 23 }));
  await expect(invalidRun.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { type: 'error' } },
  });
  invalidRun.host.discard(invalidRun.call);
  invalidRun.host.close();
});

test.each([
  { status: 204, expectedStatus: 204, outcome: { kind: 'result', result: null } },
  { status: 205, expectedStatus: 205, outcome: { kind: 'result', result: null } },
  { status: 200, expectedStatus: 502, outcome: { kind: 'error', source: 'upstream' } },
])('anthropicMessagesCountTokens classifies an empty body on HTTP $status', async ({ status, expectedStatus, outcome }) => {
  const { host, call } = runPipeline(defaultPipelines.anthropicMessagesCountTokens, {
    'http.headers': inboundHeaders,
    upstream,
    model,
    payload: { model: 'public', messages: [] },
  }, async () => new Response(null, { status }));
  const answer = await call;
  expect(answer).toMatchObject({ http: { status: expectedStatus, body: null }, outcome });
  host.discard(call);
  host.close();
});

test('openaiCompletions selects stream vs result parsing strictly from requested stream flag', async () => {
  const base = { 'http.headers': inboundHeaders, upstream, model };

  // stream: true + SSE -> stream outcome
  const streamOk = runPipeline(defaultPipelines.openaiCompletions, {
    ...base,
    payload: { model: 'public', prompt: 'hi', stream: true },
  }, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/completions');
    expect(JSON.parse(decodeBodyText(init.body))).toEqual({ model: 'native:model', prompt: 'hi', stream: true });
    return new Response('data: {"id":"cmpl_1","object":"text_completion","created":1,"model":"native:model","choices":[{"index":0,"text":"ok"}]}\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const streamOkAnswer = await streamOk.call;
  if (streamOkAnswer.outcome.kind !== 'stream') throw new Error('Expected completions stream');
  const items = await Array.fromAsync(streamOk.host.read(streamOkAnswer.outcome.stream));
  expect(items).toEqual([{ ok: true, value: { id: 'cmpl_1', object: 'text_completion', created: 1, model: 'native:model', choices: [{ index: 0, text: 'ok' }] } }]);
  streamOk.host.discard(streamOk.call);
  streamOk.host.close();

  // stream: true + 200 JSON -> 502 error (does NOT fall back to result parsing)
  const streamMismatch = runPipeline(defaultPipelines.openaiCompletions, {
    ...base,
    payload: { model: 'public', prompt: 'hi', stream: true },
  }, async () => Response.json({ id: 'cmpl_1', object: 'text_completion', created: 1, model: 'native:model', choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }] }));
  await expect(streamMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  streamMismatch.host.discard(streamMismatch.call);
  streamMismatch.host.close();

  // stream omitted + JSON -> result outcome
  const resultOk = runPipeline(defaultPipelines.openaiCompletions, {
    ...base,
    payload: { model: 'public', prompt: 'hi' },
  }, async () => Response.json({ id: 'cmpl_1', object: 'text_completion', created: 1, model: 'native:model', choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }] }));
  await expect(resultOk.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: { id: 'cmpl_1', choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }] } },
  });
  resultOk.host.discard(resultOk.call);
  resultOk.host.close();
});

test('openaiResponses normalizes vendor controls and streams SSE', async () => {
  const request: UpstreamEntryFacts<'openaiResponses'> = {
    'http.headers': inboundHeaders,
    upstream,
    model: { ...model, enabledFlags: ['vendor-qwen'] },
    payload: { model: 'public', input: [{ type: 'message', role: 'user', content: 'hi' }], reasoning: { effort: 'none' } },
  };
  const sse = [
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"native:model","status":"completed","output":[],"incomplete_details":null,"error":null}}',
    '',
    '',
  ].join('\n');
  const { host, call } = runPipeline(defaultPipelines.openaiResponses, request, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/responses');
    expect(JSON.parse(decodeBodyText(init.body))).toEqual({
      model: 'native:model',
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      enable_thinking: false,
      stream: true,
    });
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  });
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected Responses stream');
  const items = await Array.fromAsync(host.read(answer.outcome.stream));
  expect(items.map(item => item.ok ? item.value.type : item.error.kind)).toEqual([
    'response.created',
    'response.in_progress',
    'response.completed',
  ]);
  host.discard(call);
  host.close();
});

test('openaiResponsesCompact projects compact fields and decodes the compaction resource', async () => {
  const request: UpstreamEntryFacts<'openaiResponsesCompact'> = {
    'http.headers': inboundHeaders,
    upstream,
    model,
    payload: { model: 'public', input: [], store: true, prompt_cache_options: null },
  };
  const result = { id: 'compaction', object: 'response.compaction', output: [] };
  const { host, call } = runPipeline(defaultPipelines.openaiResponsesCompact, request, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/responses/compact');
    expect(JSON.parse(decodeBodyText(init.body))).toEqual({ model: 'native:model', input: [], prompt_cache_options: null });
    return Response.json(result);
  });
  await expect(call).resolves.toMatchObject({ http: { status: 200, body: null }, outcome: { kind: 'result', result } });
  host.discard(call);
  host.close();
});

test('openaiAudioTranscriptions rebuilds multipart and decides stream vs result strictly from the requested stream flag', async () => {
  const bytes = new Uint8Array([0, 1, 255]);
  const nonStreamRequest: UpstreamEntryFacts<'openaiAudioTranscriptions'> = {
    'http.headers': inboundHeaders,
    upstream,
    model,
    payload: {
      entries: [
        { name: 'model', value: 'public' },
        { name: 'file', value: { name: 'audio.wav', mediaType: 'audio/wav', bytes } },
        { name: 'timestamp_granularities[]', value: 'word' },
        { name: 'timestamp_granularities[]', value: 'segment' },
      ],
    },
  };

  // Non-streaming request parses result bytes even if upstream sends text/event-stream.
  const nonStream = runPipeline(defaultPipelines.openaiAudioTranscriptions, nonStreamRequest, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/audio/transcriptions');
    expect(init.body).toBeInstanceOf(Uint8Array);
    if (!(init.body instanceof Uint8Array)) throw new Error('Expected serialized multipart body');
    const form = await new Response(new Uint8Array(init.body), { headers: new Headers(init.headers) }).formData();
    expect(form.get('model')).toBe('native:model');
    expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
    const file = form.get('file');
    if (!(file instanceof File)) throw new Error('Expected multipart file');
    expect([file.name, file.type, new Uint8Array(await file.arrayBuffer())]).toEqual(['audio.wav', 'audio/wav', bytes]);
    return new Response('transcript\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  await expect(nonStream.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode('transcript\n') },
  });
  nonStream.host.discard(nonStream.call);
  nonStream.host.close();

  // Streaming request (stream=true) -> parses SSE stream when upstream returns text/event-stream.
  const streamRequest: UpstreamEntryFacts<'openaiAudioTranscriptions'> = {
    ...nonStreamRequest,
    payload: {
      entries: [...nonStreamRequest.payload.entries, { name: 'stream', value: 'true' }],
    },
  };
  const streamOk = runPipeline(defaultPipelines.openaiAudioTranscriptions, streamRequest, async () =>
    new Response('data: {"type":"transcript.text.done","text":"hello"}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const streamAnswer = await streamOk.call;
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected transcription stream');
  const events = await Array.fromAsync(streamOk.host.read(streamAnswer.outcome.stream));
  expect(events).toEqual([{ ok: true, value: { data: { type: 'transcript.text.done', text: 'hello' } } }]);
  streamOk.host.discard(streamOk.call);
  streamOk.host.close();

  // Streaming request (stream=true) + 200 JSON -> 502 error (strictly follows requested stream flag).
  const streamRejected = runPipeline(defaultPipelines.openaiAudioTranscriptions, streamRequest, async () =>
    Response.json({ text: 'hello' }));
  await expect(streamRejected.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  streamRejected.host.discard(streamRejected.call);
  streamRejected.host.close();
});

test('decision dials System One, preserves raw bytes, skips probes, and rejects non-System-One targets', async () => {
  const { request } = parseDecisionRequest('typesafe-systemone', {
    model: 'public',
    state: 'input',
    questions: { ok: { type: 'noul', criteria: { true: 'Yes' } } },
  });
  const responseText = '{ "answers": null, "usage": { "input_tokens": 37 } }';
  const cloud = stubUpstreamSnapshot({ ...upstream, config: { ...config, cloudUsage: true } });
  const { host, call, background } = runPipeline(defaultPipelines.decision, {
    'http.headers': inboundHeaders,
    upstream: cloud,
    model: { ...model, kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'typesafe-systemone' } },
    payload: { ...request, sourceProtocol: 'openai-decisions' },
  }, async (url, init) => {
    expect(url).toBe('https://ollama.test/proxy/v1/systemone');
    expect(decodeBodyText(init.body)).toContain('"model":"native:model"');
    return new Response(responseText, { status: 201 });
  });
  await expect(call).resolves.toMatchObject({
    http: { status: 201, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode(responseText) },
  });
  expect(background).toHaveLength(0);
  host.discard(call);
  host.close();

  const badTarget = runPipeline(defaultPipelines.decision, {
    'http.headers': inboundHeaders,
    upstream,
    model: { ...model, kind: 'decision', endpoints: { decision: {} } },
    payload: request,
  }, async () => new Response('{}'));
  await expect(badTarget.call).rejects.toThrow('must use a System One target');
  badTarget.host.close();
});

test('openaiEmbeddings consumes pre-header transport and abort outcomes, propagates panics by identity, and preserves raw numbers', async () => {
  const rawRes = runPipeline(defaultPipelines.openaiEmbeddings, embeddingsRequest, async () =>
    new Response('{"object":"list","data":[{"embedding":[0.5,1.0]}]}', { headers: { 'content-type': 'application/json' } }));
  const rawAnswer = await rawRes.call;
  if (rawAnswer.outcome.kind !== 'result') throw new Error('Expected embeddings result');
  expect(JSON.stringify(rawAnswer.outcome.result)).toBe('{"object":"list","data":[{"embedding":[0.5,1.0]}]}');
  rawRes.host.discard(rawRes.call);
  rawRes.host.close();

  const outage = runPipeline(defaultPipelines.openaiEmbeddings, embeddingsRequest, async () => {
    throw new HttpTransportError(new Error('unreachable'));
  });
  await expect(outage.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          type: 'api_error',
          message: 'unreachable',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: expect.any(String),
            cause: { name: 'Error', message: 'unreachable', stack: expect.any(String) },
          },
        },
      },
    },
  });
  outage.host.discard(outage.call);
  outage.host.close();

  const controller = new AbortController();
  controller.abort(new Error('caller left'));
  const fetcher = vi.fn<Fetcher>();
  const cancelled = runPipeline(defaultPipelines.openaiEmbeddings, embeddingsRequest, fetcher, controller.signal);
  await expect(cancelled.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } } },
  });
  expect(fetcher).not.toHaveBeenCalled();
  cancelled.host.discard(cancelled.call);
  cancelled.host.close();

  const panic = new TypeError('fetcher bug');
  const unexpected = runPipeline(defaultPipelines.openaiEmbeddings, embeddingsRequest, async () => { throw panic; });
  await expect(unexpected.call).rejects.toBe(panic);
  unexpected.host.close();
});

test('all 9 dial stages consume payload before httpTerminal and preserve an injected response canary', async () => {
  const assertNoPayload = defineFacts<object, object>().defineStage({
    name: 'test.assert-no-payload',
    through: {
      request: { needs: {}, provides: {}, consumes: [] },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      expect(Object.hasOwn(facts, 'payload')).toBe(false);
      return await scope.next(facts);
    },
  });

  const runCanary = async <Op extends UpstreamOperation>(
    pipeline: UpstreamPipeline<Op, UpstreamServices>,
    facts: UpstreamEntryFacts<Op>,
    response: Response,
  ) => {
    const { host, call } = runPipeline(pipeline, facts, async () => response);
    const answer = await call;
    if (answer.outcome.kind === 'stream') {
      await Array.fromAsync(host.read(answer.outcome.stream));
    }
    host.discard(call);
    host.close();
  };

  const decisionParsed = parseDecisionRequest('typesafe-systemone', {
    model: 'public',
    state: 'input',
    questions: { ok: { type: 'noul', criteria: { true: 'Yes' } } },
  });

  {
    const canary = createResponseCanary(ollamaFactsFor<'anthropicMessages'>());
    await runCanary(canary.space.compose('test.canary.anthropicMessages', {
      entry: ollamaEntryFor<'anthropicMessages'>(),
      exit: ollamaExitFor<'anthropicMessages'>(),
      stages: [canary.assert, dialAnthropicMessages, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model, payload: { model: 'public', max_tokens: 10, messages: [] },
    }, new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'anthropicMessagesCountTokens'>());
    await runCanary(canary.space.compose('test.canary.anthropicMessagesCountTokens', {
      entry: ollamaEntryFor<'anthropicMessagesCountTokens'>(),
      exit: ollamaExitFor<'anthropicMessagesCountTokens'>(),
      stages: [canary.assert, dialAnthropicMessagesCountTokens, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model, payload: { model: 'public', messages: [] },
    }, Response.json({ input_tokens: 5 }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiChatCompletions'>());
    await runCanary(canary.space.compose('test.canary.openaiChatCompletions', {
      entry: ollamaEntryFor<'openaiChatCompletions'>(),
      exit: ollamaExitFor<'openaiChatCompletions'>(),
      stages: [canary.assert, dialOpenAIChatCompletions, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), chatRequest, new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiCompletions'>());
    await runCanary(canary.space.compose('test.canary.openaiCompletions', {
      entry: ollamaEntryFor<'openaiCompletions'>(),
      exit: ollamaExitFor<'openaiCompletions'>(),
      stages: [canary.assert, dialOpenAICompletions, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model, payload: { model: 'public', prompt: 'hi' },
    }, Response.json({ id: 'c', object: 'text_completion', created: 1, model: 'native:model', choices: [{ index: 0, text: 'a', finish_reason: 'stop' }] }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiResponses'>());
    await runCanary(canary.space.compose('test.canary.openaiResponses', {
      entry: ollamaEntryFor<'openaiResponses'>(),
      exit: ollamaExitFor<'openaiResponses'>(),
      stages: [canary.assert, dialOpenAIResponses, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model, payload: { model: 'public', input: [] },
    }, new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","object":"response","model":"m","status":"completed","output":[],"incomplete_details":null,"error":null}}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiResponsesCompact'>());
    await runCanary(canary.space.compose('test.canary.openaiResponsesCompact', {
      entry: ollamaEntryFor<'openaiResponsesCompact'>(),
      exit: ollamaExitFor<'openaiResponsesCompact'>(),
      stages: [canary.assert, dialOpenAIResponsesCompact, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model, payload: { model: 'public', input: [] },
    }, Response.json({ id: 'c', object: 'response.compaction', output: [] }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiEmbeddings'>());
    await runCanary(canary.space.compose('test.canary.openaiEmbeddings', {
      entry: ollamaEntryFor<'openaiEmbeddings'>(),
      exit: ollamaExitFor<'openaiEmbeddings'>(),
      stages: [canary.assert, dialOpenAIEmbeddings, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), embeddingsRequest, Response.json({ object: 'list', data: [] }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'openaiAudioTranscriptions'>());
    await runCanary(canary.space.compose('test.canary.openaiAudioTranscriptions', {
      entry: ollamaEntryFor<'openaiAudioTranscriptions'>(),
      exit: ollamaExitFor<'openaiAudioTranscriptions'>(),
      stages: [canary.assert, dialOpenAIAudioTranscriptions, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream, model,
      payload: { entries: [{ name: 'model', value: 'public' }, { name: 'file', value: { name: 'a.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1]) } }] },
    }, new Response('ok', { headers: { 'content-type': 'text/plain' } }));
  }

  {
    const canary = createResponseCanary(ollamaFactsFor<'decision'>());
    await runCanary(canary.space.compose('test.canary.decision', {
      entry: ollamaEntryFor<'decision'>(),
      exit: ollamaExitFor<'decision'>(),
      stages: [canary.assert, dialDecision, assertNoPayload, canary.inject],
      ending: httpTerminal,
    }), {
      'http.headers': [], upstream,
      model: { ...model, kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'typesafe-systemone' } },
      payload: decisionParsed.request,
    }, new Response('{}', { status: 200 }));
  }
});

test('plugin refreshes usage and account at their own intervals after inference', async () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const cloud = { ...config, cloudUsage: true };
  let state: unknown = null;
  const record: UpstreamRecord = {
    id: upstream.id,
    kind: 'ollama',
    name: upstream.name,
    config: cloud,
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '',
    updatedAt: '',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 0,
  };
  const repo: UpstreamRuntimeRepo = {
    async recordUpstreamMetric() {},
    upstreams: {
      async getById() { return { ...record, state, version: 1 }; },
      async saveState(_id, mutate) { state = mutate(state, 1); },
    },
  };
  const plugin = createOllamaPlugin({ repo });
  const chatPipeline = plugin.pipelines.openaiChatCompletions;
  if (chatPipeline === undefined) throw new Error('Expected openaiChatCompletions pipeline');
  const paths: string[] = [];

  const infer = async () => {
    paths.length = 0;
    const { host, call, background } = runPipeline(
      chatPipeline,
      { ...chatRequest, upstream: stubUpstreamSnapshot({ ...upstream, config: cloud }) },
      async url => {
        const path = new URL(url).pathname.replace(/^\/proxy/u, '');
        paths.push(path);
        if (path === '/api/usage') return Response.json(USAGE_TOTALS);
        if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
        if (path === '/api/me') return Response.json({ Name: 'Ollama account', Plan: 'free' });
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    );
    const answer = await call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
    expect(await Array.fromAsync(host.read(answer.outcome.stream))).toEqual([]);
    host.discard(call);
    host.close();
    await Promise.all(background);
    return paths.toSorted();
  };

  try {
    expect(await infer()).toEqual(['/api/balance', '/api/me', '/api/usage', '/v1/chat/completions']);
    expect(await infer()).toEqual(['/v1/chat/completions']);
    clock.mockReturnValue(now + OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS);
    expect(await infer()).toEqual(['/api/balance', '/api/usage', '/v1/chat/completions']);
    clock.mockReturnValue(now + OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS);
    expect(await infer()).toEqual(['/api/balance', '/api/me', '/api/usage', '/v1/chat/completions']);
  } finally {
    clock.mockRestore();
  }
});
