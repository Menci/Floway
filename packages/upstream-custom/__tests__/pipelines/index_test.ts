import { expect, test, vi } from 'vitest';

import { geminiGenerateContentDial } from '../../src/pipelines/chat/gemini-generate-content/stages/dial.ts';
import { IMAGE_RESULT_BODY_BYTES, TEXT_RESULT_BODY_BYTES, decodeJsonObject, keepBytes } from '../../src/pipelines/common/lib/http.ts';
import { createDialJsonHybridStage } from '../../src/pipelines/common/stages/dial-json-hybrid.ts';
import { createDialJsonResultStage } from '../../src/pipelines/common/stages/dial-json-result.ts';
import { createFilterIngressHeadersStage } from '../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { decisionDial } from '../../src/pipelines/decision/decision/stages/dial.ts';
import { openaiImagesEditsDial } from '../../src/pipelines/image/openai-images-edits/stages/dial.ts';
import { customPipelines } from '../../src/pipelines/index.ts';
import { rerankDial } from '../../src/pipelines/rerank/rerank/stages/dial.ts';
import { baseConfig, baseModel, baseUpstream, decodeJsonBody, decodeMultipartBody, runPipeline, sseBody } from '../fixtures.ts';
import { HttpTransportError, type FetchInit, type Fetcher, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { decodeOpenAIImagesGenerationsStream } from '@floway-dev/protocols/openai-images';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamEntryFacts,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const alphaPayload: UpstreamPayload<'alphaSearch'> = { model: 'public-model', query: 'example' };
const messagesPayload: UpstreamPayload<'anthropicMessagesCountTokens'> = { model: 'public-model', messages: [] };
const chatPayload: UpstreamPayload<'openaiChatCompletions'> = { model: 'public-model', messages: [] };
const completionsPayload: UpstreamPayload<'openaiCompletions'> = { model: 'public-model', prompt: 'example' };
const responsesPayload: UpstreamPayload<'openaiResponses'> = { model: 'public-model', input: [] };
const compactPayload: UpstreamPayload<'openaiResponsesCompact'> = {
  ...responsesPayload,
  store: false,
  service_tier: 'operator-tier',
  prompt_cache_options: null,
};
const geminiModel: UpstreamModelSnapshot = { ...baseModel, upstreamModelId: 'models/native/model' };
const geminiPayload: UpstreamPayload<'geminiGenerateContent'> = { contents: [{ parts: [{ text: 'prompt' }] }] };
const geminiCount: UpstreamPayload<'geminiGenerateContentCountTokens'> = {
  generateContentRequest: { ...geminiPayload, model: 'public-model', systemInstruction: { parts: [{ text: 'system' }] } },
};
const imagePayload: UpstreamPayload<'openaiImagesGenerations'> = {
  model: 'public-model',
  prompt: 'draw this',
  quality: 'upstream-quality',
  size: 'upstream-size',
};
const imageFile = { name: 'image.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) };
const audioFile = { name: 'voice.wav', mediaType: 'audio/wav', bytes: new Uint8Array([4, 5, 6]) };
const transcriptionsPayload: UpstreamPayload<'openaiAudioTranscriptions'> = {
  entries: [
    { name: 'model', value: 'public-model' },
    { name: 'file', value: audioFile },
    { name: 'response_format', value: 'vendor-format' },
    { name: 'timestamp_granularities[]', value: 'word' },
    { name: 'timestamp_granularities[]', value: 'segment' },
  ],
};
const imagesEditsPayload: UpstreamPayload<'openaiImagesEdits'> = {
  images: [{ type: 'upload', file: imageFile }],
  parameters: { prompt: 'edit this', quality: 'upstream-quality' },
};
const rerankPayload: UpstreamPayload<'rerank'> = {
  sourceProtocol: 'cohere-v2',
  raw: { model: 'public-model', query: 'query', documents: ['document'], extra: 'retained' },
  query: 'query',
  documents: ['document'],
};
const decisionPayload: UpstreamPayload<'decision'> = {
  sourceProtocol: 'openai-decisions',
  raw: { model: 'public-model', state: 'evidence', questions: [], extra: 'retained' },
  state: { kind: 'text', value: 'evidence' },
  questions: [],
};
const rerankModel: UpstreamModelSnapshot = { ...baseModel, rerankTarget: { protocol: 'cohere-v2', path: '/ranking' } };
const decisionModel: UpstreamModelSnapshot = { ...baseModel, decisionTarget: { protocol: 'openai-decisions', path: '/decide' } };

const checkDial = async <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  facts: UpstreamEntryFacts<Op>,
  path: string,
  inspect: (init: FetchInit) => void | Promise<void>,
) => {
  const fetcher = vi.fn<Fetcher>(async (url, init) => {
    expect(url).toBe(`https://custom.test/prefix${path}`);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('x-test-route')).toBe('provider-route');
    await inspect(init);
    return Response.json({ error: { message: 'try another provider' } }, { status: 429 });
  });
  const { host, call } = runPipeline(pipeline, facts, fetcher);
  expect(await call).toMatchObject({
    http: { status: 429, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'try another provider' } } },
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  host.discard(call);
  host.close();
};

const verifyJson = (body: object, auth = 'authorization', value = 'Bearer wire-key') => (init: FetchInit) => {
  expect(new Headers(init.headers).get(auth)).toBe(value);
  expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  expect(decodeJsonBody(init)).toEqual(body);
};

test('dials all 13 JSON operations at their configured endpoints with native model and protocol authentication', async () => {
  const common = { 'http.headers': [], upstream: baseUpstream, model: baseModel };
  await Promise.all([
    checkDial(customPipelines.alphaSearch, { ...common, payload: alphaPayload }, '/v1/alpha/search', verifyJson({ ...alphaPayload, model: 'native-model' })),
    checkDial(
      customPipelines.anthropicMessages,
      { ...common, payload: { ...messagesPayload, max_tokens: 32 } },
      '/anthropic',
      verifyJson({ ...messagesPayload, max_tokens: 32, model: 'native-model', stream: true }, 'x-api-key', 'wire-key'),
    ),
    checkDial(
      customPipelines.anthropicMessagesCountTokens,
      { ...common, payload: messagesPayload },
      '/anthropic/count_tokens',
      verifyJson({ ...messagesPayload, model: 'native-model' }, 'x-api-key', 'wire-key'),
    ),
    checkDial(customPipelines.decision, { ...common, model: decisionModel, payload: decisionPayload }, '/decide', verifyJson({ ...decisionPayload.raw, model: 'native-model' })),
    checkDial(
      customPipelines.geminiGenerateContent,
      { ...common, model: geminiModel, payload: geminiPayload },
      '/gemini/models/native%2Fmodel:streamGenerateContent?alt=sse',
      verifyJson(geminiPayload, 'x-goog-api-key', 'wire-key'),
    ),
    checkDial(
      customPipelines.geminiGenerateContentCountTokens,
      { ...common, model: geminiModel, payload: geminiCount },
      '/gemini/models/native%2Fmodel:countTokens',
      verifyJson({ generateContentRequest: { ...geminiCount.generateContentRequest, model: 'models/native/model' } }, 'x-goog-api-key', 'wire-key'),
    ),
    checkDial(
      customPipelines.openaiChatCompletions,
      { ...common, payload: chatPayload },
      '/v1/chat/completions',
      verifyJson({ ...chatPayload, model: 'native-model', stream: true }),
    ),
    checkDial(customPipelines.openaiCompletions, { ...common, payload: completionsPayload }, '/v1/completions', verifyJson({ ...completionsPayload, model: 'native-model' })),
    checkDial(
      customPipelines.openaiEmbeddings,
      { ...common, payload: { model: 'public-model', input: 'example' } },
      '/v1/embeddings',
      verifyJson({ model: 'native-model', input: 'example' }),
    ),
    checkDial(customPipelines.openaiImagesGenerations, { ...common, payload: imagePayload }, '/v1/images/generations', verifyJson({ ...imagePayload, model: 'native-model' })),
    checkDial(
      customPipelines.openaiResponses,
      { ...common, payload: responsesPayload },
      '/custom-responses',
      verifyJson({ ...responsesPayload, model: 'native-model', stream: true }),
    ),
    checkDial(
      customPipelines.openaiResponsesCompact,
      { ...common, payload: compactPayload },
      '/custom-responses/compact',
      verifyJson({ ...responsesPayload, service_tier: 'operator-tier', prompt_cache_options: null, model: 'native-model' }),
    ),
    checkDial(customPipelines.rerank, { ...common, model: rerankModel, payload: rerankPayload }, '/ranking', verifyJson({ ...rerankPayload.raw, model: 'native-model' })),
  ]);
});

test('rebuilds multipart bodies for openaiImagesEdits and openaiAudioTranscriptions with native model and ordered fields', async () => {
  const common = { 'http.headers': [], upstream: baseUpstream, model: baseModel };
  await checkDial(customPipelines.openaiImagesEdits, { ...common, payload: imagesEditsPayload }, '/v1/images/edits', async init => {
    const form = await decodeMultipartBody(init);
    expect(form.get('model')).toBe('native-model');
    expect(form.get('quality')).toBe('upstream-quality');
    const image = form.get('image');
    if (!(image instanceof File)) throw new Error('Expected uploaded image');
    expect([image.name, image.type, new Uint8Array(await image.arrayBuffer())]).toEqual([
      imageFile.name,
      imageFile.mediaType,
      imageFile.bytes,
    ]);
  });
  await checkDial(customPipelines.openaiAudioTranscriptions, { ...common, payload: transcriptionsPayload }, '/v1/audio/transcriptions', async init => {
    const form = await decodeMultipartBody(init);
    expect(form.get('model')).toBe('native-model');
    expect(form.get('response_format')).toBe('vendor-format');
    expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
    const audio = form.get('file');
    if (!(audio instanceof File)) throw new Error('Expected uploaded audio');
    expect([audio.name, audio.type, new Uint8Array(await audio.arrayBuffer())]).toEqual([
      audioFile.name,
      audioFile.mediaType,
      audioFile.bytes,
    ]);
  });
});

test('selects stream vs result strictly from requested stream flag on completions and image operations', async () => {
  // openaiCompletions: stream=true with JSON response -> 502 error.
  const completionsStreamMismatch = runPipeline(
    customPipelines.openaiCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...completionsPayload, stream: true },
    },
    async () => Response.json({ id: 'c', object: 'text_completion', created: 1, model: 'native-model', choices: [] }),
  );
  await expect(completionsStreamMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  completionsStreamMismatch.host.discard(completionsStreamMismatch.call);
  completionsStreamMismatch.host.close();

  // openaiCompletions: non-stream with SSE response -> 502 JSON parse error (never sniffs into stream).
  const completionsNonStreamSse = runPipeline(
    customPipelines.openaiCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: completionsPayload,
    },
    async () => sseBody('data: {"id":"c","object":"text_completion","created":1,"model":"native-model","choices":[]}\n\ndata: [DONE]\n\n'),
  );
  await expect(completionsNonStreamSse.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  completionsNonStreamSse.host.discard(completionsNonStreamSse.call);
  completionsNonStreamSse.host.close();

  // openaiCompletions: stream=true with SSE response -> stream outcome.
  const completionsStreamOk = runPipeline(
    customPipelines.openaiCompletions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...completionsPayload, stream: true },
    },
    async () => sseBody('data: {"id":"c","object":"text_completion","created":1,"model":"native-model","choices":[{"index":0,"text":"hi","finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
  );
  const compAnswer = await completionsStreamOk.call;
  if (compAnswer.outcome.kind !== 'stream') throw new Error('Expected completions stream');
  const compItems = [];
  for await (const item of completionsStreamOk.host.read(compAnswer.outcome.stream)) compItems.push(item);
  expect(compItems).toHaveLength(1);
  expect(compItems[0]?.ok).toBe(true);
  completionsStreamOk.host.discard(completionsStreamOk.call);
  completionsStreamOk.host.close();

  // openaiImagesGenerations: stream=true with SSE -> stream; stream=true with JSON -> 502;
  // non-stream with JSON -> result; non-stream with SSE -> 502 (never sniffs content-type).
  const imgGenStream = runPipeline(
    customPipelines.openaiImagesGenerations,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...imagePayload, stream: true },
    },
    async () => sseBody('event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"YQ=="}\n\n'),
  );
  const imgGenAnswer = await imgGenStream.call;
  if (imgGenAnswer.outcome.kind !== 'stream') throw new Error('Expected image generation stream');
  const imgGenEvents = [];
  for await (const item of imgGenStream.host.read(imgGenAnswer.outcome.stream)) imgGenEvents.push(item);
  expect(imgGenEvents).toHaveLength(1);
  imgGenStream.host.discard(imgGenStream.call);
  imgGenStream.host.close();

  const imgGenStreamMismatch = runPipeline(
    customPipelines.openaiImagesGenerations,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...imagePayload, stream: true },
    },
    async () => Response.json({ created: 1, data: [{ b64_json: 'YQ==' }] }),
  );
  await expect(imgGenStreamMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  imgGenStreamMismatch.host.discard(imgGenStreamMismatch.call);
  imgGenStreamMismatch.host.close();

  const imgGenOk = runPipeline(
    customPipelines.openaiImagesGenerations,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: imagePayload,
    },
    async () => Response.json({ created: 1, data: [{ b64_json: 'YQ==' }] }),
  );
  await expect(imgGenOk.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: { created: 1, data: [{ b64_json: 'YQ==' }] } },
  });
  imgGenOk.host.discard(imgGenOk.call);
  imgGenOk.host.close();

  const imgGenNonStreamSse = runPipeline(
    customPipelines.openaiImagesGenerations,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: imagePayload,
    },
    async () => sseBody('event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"YQ=="}\n\n'),
  );
  await expect(imgGenNonStreamSse.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  imgGenNonStreamSse.host.discard(imgGenNonStreamSse.call);
  imgGenNonStreamSse.host.close();

  // openaiImagesEdits: stream=true (boolean) with SSE -> stream; stream='true' with JSON -> 502;
  // non-stream with JSON -> result; non-stream with SSE -> 502 (never sniffs content-type).
  const imgEditStreamBool = runPipeline(
    customPipelines.openaiImagesEdits,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...imagesEditsPayload, parameters: { ...imagesEditsPayload.parameters, stream: true } },
    },
    async () => sseBody('event: image_edit.completed\ndata: {"type":"image_edit.completed","b64_json":"YQ=="}\n\n'),
  );
  const imgEditStreamAnswer = await imgEditStreamBool.call;
  if (imgEditStreamAnswer.outcome.kind !== 'stream') throw new Error('Expected image edit stream');
  const imgEditEvents = [];
  for await (const item of imgEditStreamBool.host.read(imgEditStreamAnswer.outcome.stream)) imgEditEvents.push(item);
  expect(imgEditEvents).toHaveLength(1);
  imgEditStreamBool.host.discard(imgEditStreamBool.call);
  imgEditStreamBool.host.close();

  const imgEditStreamMismatch = runPipeline(
    customPipelines.openaiImagesEdits,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: { ...imagesEditsPayload, parameters: { ...imagesEditsPayload.parameters, stream: 'true' } },
    },
    async () => Response.json({ data: [] }),
  );
  await expect(imgEditStreamMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  imgEditStreamMismatch.host.discard(imgEditStreamMismatch.call);
  imgEditStreamMismatch.host.close();

  const imgEditOk = runPipeline(
    customPipelines.openaiImagesEdits,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: imagesEditsPayload,
    },
    async () => Response.json({ created: 1, data: [{ b64_json: 'YQ==' }] }),
  );
  await expect(imgEditOk.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: { created: 1, data: [{ b64_json: 'YQ==' }] } },
  });
  imgEditOk.host.discard(imgEditOk.call);
  imgEditOk.host.close();

  const imgEditNonStreamSse = runPipeline(
    customPipelines.openaiImagesEdits,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: imagesEditsPayload,
    },
    async () => sseBody('event: image_edit.completed\ndata: {"type":"image_edit.completed","b64_json":"YQ=="}\n\n'),
  );
  await expect(imgEditNonStreamSse.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  imgEditNonStreamSse.host.discard(imgEditNonStreamSse.call);
  imgEditNonStreamSse.host.close();
});

test('uses custom alphaSearch path and sends no credentials when apiKey is empty', async () => {
  const anonymous = {
    ...baseUpstream,
    config: { ...baseConfig, apiKey: '', pathOverrides: { ...baseConfig.pathOverrides, '/alpha/search': '/api/search' } },
  };
  const inspect = (init: FetchInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-api-key')).toBeNull();
    expect(headers.get('anthropic-version')).toBeNull();
  };
  await checkDial(customPipelines.alphaSearch, { 'http.headers': [], upstream: anonymous, model: baseModel, payload: alphaPayload }, '/api/search', inspect);
  await checkDial(
    customPipelines.anthropicMessages,
    { 'http.headers': [], upstream: anonymous, model: baseModel, payload: { ...messagesPayload, max_tokens: 32 } },
    '/anthropic',
    inspect,
  );
});

test('preserves upstream HTTP errors, renders plain-text errors, handles dial errors and aborts, and propagates panics', async () => {
  const request: UpstreamEntryFacts<'openaiEmbeddings'> = {
    'http.headers': [],
    upstream: baseUpstream,
    model: baseModel,
    payload: { model: 'public-model', input: 'example' },
  };
  const headerLines = [['x-limit', 'one'], ['x-limit', 'two']] as const;
  const upstreamError = runPipeline(
    customPipelines.openaiEmbeddings,
    request,
    async () => Object.assign(new Response('{"error":{"code":429,"message":"slow down"}}', {
      status: 429,
      statusText: 'Rate Limited',
    }), { headerLines }),
  );
  const answer = await upstreamError.call;
  expect(answer.http).toEqual({
    status: 429,
    statusText: 'Rate Limited',
    headers: headerLines,
    body: null,
    startedAt: expect.any(Number),
  });
  expect(answer.outcome).toEqual({
    kind: 'error',
    source: 'upstream',
    error: { error: { code: 429, message: 'slow down' } },
  });
  upstreamError.host.discard(upstreamError.call);
  upstreamError.host.close();

  const textError = runPipeline(
    customPipelines.openaiEmbeddings,
    request,
    async () => new Response('upstream said no', { status: 403 }),
  );
  await expect(textError.call).resolves.toMatchObject({
    http: { status: 403, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { type: 'invalid_request_error', message: 'upstream said no' } } },
  });
  textError.host.discard(textError.call);
  textError.host.close();

  const outage = runPipeline(
    customPipelines.openaiEmbeddings,
    request,
    async () => { throw new HttpTransportError(new Error('dial failed')); },
  );
  await expect(outage.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          type: 'server_error',
          message: 'dial failed',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: expect.any(String),
            cause: { name: 'Error', message: 'dial failed', stack: expect.any(String) },
          },
        },
      },
    },
  });
  outage.host.discard(outage.call);
  outage.host.close();

  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const cancelled = runPipeline(
    customPipelines.openaiEmbeddings,
    request,
    async (_url, { signal }) => {
      started.resolve();
      return await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    },
    controller.signal,
  );
  await started.promise;
  controller.abort(new Error('client disconnected'));
  await expect(cancelled.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } } },
  });
  cancelled.host.discard(cancelled.call);
  cancelled.host.close();

  const panic = new TypeError('unexpected fetch bug');
  const broken = runPipeline(customPipelines.openaiEmbeddings, request, async () => { throw panic; });
  await expect(broken.call).rejects.toBe(panic);
  broken.host.discard(broken.call);
  broken.host.close();
});

test('preserves raw response bytes for rerank, decision, and alphaSearch and fails loudly when target metadata is missing', async () => {
  const encoder = new TextEncoder();
  const ranking = '{ "results":[{"index":0,"relevance_score":1.0}] }';
  const rerankRun = runPipeline(
    customPipelines.rerank,
    { 'http.headers': [], upstream: baseUpstream, model: rerankModel, payload: rerankPayload },
    async () => new Response(ranking, { status: 201 }),
  );
  await expect(rerankRun.call).resolves.toMatchObject({
    http: { status: 201, body: null },
    outcome: { kind: 'result', result: encoder.encode(ranking) },
  });
  rerankRun.host.discard(rerankRun.call);
  rerankRun.host.close();

  const choice = '{ "answers":[{"name":"wanted","type":"predicate","probability":0.50}] }';
  const decisionRun = runPipeline(
    customPipelines.decision,
    { 'http.headers': [], upstream: baseUpstream, model: decisionModel, payload: decisionPayload },
    async () => new Response(choice),
  );
  await expect(decisionRun.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: encoder.encode(choice) },
  });
  decisionRun.host.discard(decisionRun.call);
  decisionRun.host.close();

  const searchBytes = '{"results":[{"url":"https://example.com"}]}';
  const alphaRun = runPipeline(
    customPipelines.alphaSearch,
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: alphaPayload },
    async () => new Response(searchBytes),
  );
  await expect(alphaRun.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: encoder.encode(searchBytes) },
  });
  alphaRun.host.discard(alphaRun.call);
  alphaRun.host.close();

  // Missing target panics loudly.
  const missingRerank = runPipeline(
    customPipelines.rerank,
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: rerankPayload },
    async () => new Response('{}'),
  );
  await expect(missingRerank.call).rejects.toThrow('Rerank model public-model has no outbound target');
  missingRerank.host.discard(missingRerank.call);
  missingRerank.host.close();

  const missingDecision = runPipeline(
    customPipelines.decision,
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: decisionPayload },
    async () => new Response('{}'),
  );
  await expect(missingDecision.call).rejects.toThrow('Decision model public-model has no outbound target');
  missingDecision.host.discard(missingDecision.call);
  missingDecision.host.close();
});

test('rerank uses the target default path when target.path is omitted', async () => {
  await checkDial(
    customPipelines.rerank,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: { ...baseModel, rerankTarget: { protocol: 'cohere-v2' } },
      payload: { ...rerankPayload, sourceProtocol: 'cohere-v1', topN: 1 },
    },
    '/v2/rerank',
    verifyJson({ model: 'native-model', query: 'query', documents: ['document'], top_n: 1 }),
  );
});

test('all remaining dial stages preserve response canary', async () => {
  const executeCanary = async <Op extends UpstreamOperation>(
    pipeline: UpstreamPipeline<Op, UpstreamServices>,
    facts: UpstreamEntryFacts<Op>,
    response: () => Response,
  ) => {
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(pipeline), facts, {
      services: createTestUpstreamServices(async () => response()),
    });
    const answer = await call;
    if (answer.outcome.kind === 'stream') {
      for await (const _ of host.read(answer.outcome.stream)) {
        // drain
      }
    }
    host.discard(call);
    host.close();
  };

  const alphaCanary = createResponseCanary(upstreamFactsFor<'alphaSearch'>());
  await executeCanary(
    alphaCanary.space.compose('test.alphaSearch.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
      stages: [
        alphaCanary.assert,
        createFilterIngressHeadersStage<'alphaSearch'>('bearer'),
        createDialJsonResultStage({
          operation: 'alphaSearch',
          pathKey: '/alpha/search',
          auth: 'bearer',
          decodeResult: keepBytes,
          maxResultBodyBytes: TEXT_RESULT_BODY_BYTES,
          toOutcome: outcome => outcome,
        }),
        alphaCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: alphaPayload },
    () => Response.json({ results: [] }),
  );

  const imgGenCanary = createResponseCanary(upstreamFactsFor<'openaiImagesGenerations'>());
  await executeCanary(
    imgGenCanary.space.compose('test.openaiImagesGenerations.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
      },
      stages: [
        imgGenCanary.assert,
        createFilterIngressHeadersStage<'openaiImagesGenerations'>('bearer'),
        createDialJsonHybridStage({
          operation: 'openaiImagesGenerations',
          pathKey: '/images/generations',
          auth: 'bearer',
          wantsStream: payload => payload.stream === true,
          decodeStream: decodeOpenAIImagesGenerationsStream,
          decodeResult: decodeJsonObject,
          maxResultBodyBytes: IMAGE_RESULT_BODY_BYTES,
          toOutcome: outcome => outcome,
        }),
        imgGenCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: imagePayload },
    () => Response.json({ data: [] }),
  );

  const geminiCanary = createResponseCanary(upstreamFactsFor<'geminiGenerateContent'>());
  await executeCanary(
    geminiCanary.space.compose('test.geminiGenerateContent.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
      stages: [
        geminiCanary.assert,
        createFilterIngressHeadersStage<'geminiGenerateContent'>('x-goog-api-key'),
        geminiGenerateContentDial,
        geminiCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: geminiModel, payload: geminiPayload },
    () => sseBody('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'),
  );

  const imgEditsCanary = createResponseCanary(upstreamFactsFor<'openaiImagesEdits'>());
  await executeCanary(
    imgEditsCanary.space.compose('test.openaiImagesEdits.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      stages: [
        imgEditsCanary.assert,
        createFilterIngressHeadersStage<'openaiImagesEdits'>('bearer'),
        openaiImagesEditsDial,
        imgEditsCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: baseModel, payload: imagesEditsPayload },
    () => Response.json({ data: [] }),
  );

  const rerankCanary = createResponseCanary(upstreamFactsFor<'rerank'>());
  await executeCanary(
    rerankCanary.space.compose('test.rerank.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'rerank'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
      stages: [
        rerankCanary.assert,
        createFilterIngressHeadersStage<'rerank'>('bearer'),
        rerankDial,
        rerankCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: rerankModel, payload: rerankPayload },
    () => Response.json({ results: [] }),
  );

  const decisionCanary = createResponseCanary(upstreamFactsFor<'decision'>());
  await executeCanary(
    decisionCanary.space.compose('test.decision.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'decision'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
      stages: [
        decisionCanary.assert,
        createFilterIngressHeadersStage<'decision'>('bearer'),
        decisionDial,
        decisionCanary.inject,
      ],
      ending: httpTerminal,
    }),
    { 'http.headers': [], upstream: baseUpstream, model: decisionModel, payload: decisionPayload },
    () => Response.json({ answers: [] }),
  );
});
