import { describe, expect, test } from 'vitest';

import { azurePipelines } from '../src/pipelines/index.ts';
import { azureUpstreamRegistration } from '../src/registration.ts';
import { directFetcher, isReplayableBody, readReplayableBody, type Fetcher, type FetchInit } from '@floway-dev/http';
import {
  compose,
  defineBranch,
  dynamic,
  getHeader,
  isStream,
  required,
  type HostScope,
  type HttpHeaders,
  type Pipeline,
} from '@floway-dev/pipeline';
import { jsonResponse, runPipeline, sseResponse } from '@floway-dev/test-utils';
import { parseDecisionRequest } from '@floway-dev/translate/decision';
import {
  protocolOpSpaces,
  toUpstreamSnapshot,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type UpstreamModel,
  type UpstreamModelConfig,
  type ProtocolOpMap,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import { stubIncrementalByteHasher, stubUpstreamRuntimeRepo, stubUpstreamServices, type UpstreamPipelineRequest } from '@floway-dev/upstream/testing';

type AzureOp = keyof typeof azurePipelines;
type AzureDirectRequest<Op extends AzureOp> =
  (typeof azurePipelines)[Op] extends Pipeline<infer Req, any, any> ? Req : never;

const readBodyInit = async (body: FetchInit['body']): Promise<BodyInit | null> =>
  isReplayableBody(body) ? await readReplayableBody(body) : (body ?? null);

const readBodyJson = async (body: FetchInit['body']): Promise<Record<string, unknown>> =>
  JSON.parse(await new Response(await readBodyInit(body)).text()) as Record<string, unknown>;

const defaultAzureModels: UpstreamModelConfig[] = [
  {
    upstreamModelId: 'gpt-prod',
    publicModelId: 'gpt-public',
    kind: 'generation',
    endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
    display_name: 'GPT Public',
    limits: { max_context_window_tokens: 128000 },
  },
  {
    upstreamModelId: 'gpt-small',
    publicModelId: ' ',
    kind: 'generation',
    endpoints: { openaiChatCompletions: {} },
  },
];

const azureRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord & { readonly version: number } => {
  const config = {
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-key',
  };
  const { config: overrideConfig, ...rest } = overrides;

  return {
    id: 'up_azure',
    kind: 'azure',
    version: 1,
    name: 'Azure Resource',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-05-21T00:00:00.000Z',
    updatedAt: '2026-05-21T00:00:00.000Z',
    state: null,
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    ...rest,
    config: overrideConfig ?? config,
  };
};

const runAzurePipeline = async <Op extends AzureOp>(
  op: Op,
  req: AzureDirectRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: OperationResponse<Op>, host: HostScope) => void | Promise<void>,
  responsesSession?: UpstreamServices['responsesSession'],
): Promise<OperationResponse<Op>> => {
  const pipeline = azurePipelines[op] as Pipeline<
    AzureDirectRequest<Op>,
    OperationResponse<Op>,
    UpstreamServices
  >;
  const result = await runPipeline(
    pipeline,
    req,
    stubUpstreamServices({
      http: { fetcher: () => fetcher },
      ...(responsesSession !== undefined ? { responsesSession } : {}),
    }),
    onResponse === undefined ? {} : { onResponse },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result.response;
};

describe('azureUpstreamRegistration', () => {
  test('exposes all 11 Azure pipelines on azureUpstreamRegistration.pipelines', () => {
    expect(Object.keys(azureUpstreamRegistration.pipelines).sort()).toEqual([
      'anthropicMessages',
      'anthropicMessagesCountTokens',
      'decision',
      'openaiAudioSpeech',
      'openaiAudioTranscriptions',
      'openaiChatCompletions',
      'openaiCompletions',
      'openaiEmbeddings',
      'openaiImagesEdits',
      'openaiImagesGenerations',
      'openaiResponses',
    ]);
  });

  test('projects configured models into upstream models with resolved options', async () => {
    const record = azureRecord({ optionOverrides: { openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false' } });
    const models = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });

    expect(models[0]?.options.openaiChatCompletionsDisableThinkingStyle).toBe('qwen-enable-thinking-false');
    expect(
      models.map(model => ({
        id: model.id,
        displayName: model.display_name,
        endpoints: model.endpoints,
        upstreamData: model.upstreamData,
      })),
    ).toEqual([
      {
        id: 'gpt-public',
        displayName: 'GPT Public',
        endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
        upstreamData: { upstreamModelId: 'gpt-prod' },
      },
      {
        id: 'gpt-small',
        displayName: undefined,
        endpoints: { openaiChatCompletions: {} },
        upstreamData: { upstreamModelId: 'gpt-small' },
      },
    ]);
    expect(models.map(model => model.opaqueBlobCompatibilityScope)).toEqual([
      { bindToUpstream: true },
      { bindToUpstream: true },
    ]);
    expect(models[0]!.limits.max_context_window_tokens).toBe(128000);
  });

  test('contravariant dispatch via dynamic branch drops inbound.http.headers structurally when upstream omits it', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [upstreamModel] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });

    const dispatchBranch = defineBranch({
      name: 'test:dispatch-upstream',
      request: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap['openaiEmbeddings']['request']['payload']>(),
        'inbound.http.headers': required<HttpHeaders>(),
      },
      to: dynamic({}),
      execute: async (req, scope) => await scope.to.azure!(req),
    });
    const callerPipeline = compose({
      name: 'test:caller',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: OPERATION_RESPONSE,
      stages: [dispatchBranch.to({ azure: azureUpstreamRegistration.pipelines.openaiEmbeddings! })],
    });

    let seenHeaders: Headers | undefined;
    const inboundHeaders: HttpHeaders = [['x-client-leak', 'must-not-forward']];
    const req: UpstreamPipelineRequest<'openaiEmbeddings'> = {
      'inbound.http.headers': inboundHeaders,
      upstream: snapshot,
      model: upstreamModel!,
      payload: { input: 'hello' },
    };

    const result = await runPipeline(
      callerPipeline,
      req,
      stubUpstreamServices({
        http: {
          fetcher: () => async (_url, init) => {
            seenHeaders = new Headers(init.headers);
            return jsonResponse({ object: 'list', data: [], model: 'gpt-prod' });
          },
        },
      }),
    );

    expect(result.response.response.ok).toBe(true);
    expect(seenHeaders?.get('api-key')).toBe('az-key');
    expect(seenHeaders?.get('x-client-leak')).toBeNull();
  });

  test('sends upstream model ids, api-key headers, and fills empty namespace descriptions', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [upstreamModel] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });
    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

    const fetcher: Fetcher = async (url, init) => {
      const headers = new Headers(init.headers);
      const body = await readBodyJson(init.body);
      seen.push({ url, headers, body });
      if (url.endsWith('/chat/completions')) {
        return sseResponse(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-prod","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'
          + 'data: [DONE]\n\n',
        );
      }
      if (url.endsWith('/responses')) {
        return sseResponse(
          'event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"gpt-prod","output":[]}}\n\n',
        );
      }
      return jsonResponse({ object: 'list', data: [], model: 'gpt-prod' });
    };

    const chatRes = await runAzurePipeline(
      'openaiChatCompletions',
      {
        upstream: snapshot,
        model: upstreamModel!,
        payload: { messages: [{ role: 'user', content: 'hello' }] },
      },
      fetcher,
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
        }
      },
    );
    expect(typeof chatRes['outbound.dialStartedAt']).toBe('number');
    expect(chatRes.response.ok && chatRes.response.value.head.status).toBe(200);

    await runAzurePipeline(
      'openaiResponses',
      {
        upstream: snapshot,
        model: upstreamModel!,
        action: 'generate',
        payload: {
          input: [{
            type: 'additional_tools',
            role: 'developer',
            tools: [{
              type: 'namespace',
              name: 'functions',
              description: '',
              tools: [{ type: 'function', name: 'lookup', description: 'Look up a record.', parameters: { type: 'object', properties: {} } }],
            }],
          }],
        },
      },
      fetcher,
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
        }
      },
    );

    const embRes = await runAzurePipeline(
      'openaiEmbeddings',
      {
        upstream: snapshot,
        model: upstreamModel!,
        payload: { input: 'hello' },
      },
      fetcher,
    );
    expect(embRes.response.ok).toBe(true);
    if (embRes.response.ok) {
      expect(embRes.response.value.body).toEqual({ object: 'list', data: [], model: 'gpt-prod' });
    }

    expect(seen.map(item => item.url)).toEqual([
      'https://example.openai.azure.com/openai/v1/chat/completions',
      'https://example.openai.azure.com/openai/v1/responses',
      'https://example.openai.azure.com/openai/v1/embeddings',
    ]);
    expect(seen.map(item => item.body.model)).toEqual(['gpt-prod', 'gpt-prod', 'gpt-prod']);
    expect(seen[0]!.body.stream).toBe(true);
    expect(seen[1]!.body.stream).toBe(true);
    for (const item of seen) {
      expect(item.headers.get('api-key')).toBe('az-key');
    }
    const responsesInput = (seen[1]!.body.input as Array<{ tools: Array<{ description: string }> }>)[0]!;
    expect(responsesInput.tools[0]!.description).toBe('Tools in the functions namespace.');
  });

  test('passes expectedChoices from payload.n to decodeOpenAIChatCompletionsStream', async () => {
    const record = azureRecord();
    const [upstreamModel] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });
    const fetcher: Fetcher = async () => sseResponse(
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-prod","choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}\n\n',
    );

    const errors: string[] = [];
    await runAzurePipeline(
      'openaiChatCompletions',
      {
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { messages: [{ role: 'user', content: 'hi' }], n: 2 },
      },
      fetcher,
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          if (!item.ok) errors.push(item.error.kind);
        }
      },
    );
    expect(errors).toEqual(['incomplete']);
  });

  test('openaiResponses compact action projects payload via toCompactPayloadShape, fills namespace descriptions, synthesizes SSE, and preserves upstream errors', async () => {
    const record = azureRecord();
    const [upstreamModel] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });

    let observedUrl = '';
    let observedBody: Record<string, unknown> | undefined;
    let terminalResponse: unknown;
    await runAzurePipeline(
      'openaiResponses',
      {
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        action: 'compact',
        payload: {
          tools: [{ type: 'namespace', name: 'top_ns', description: '', tools: [] }],
          temperature: 0.5,
          store: true,
          instructions: 'keep short',
          input: [{
            type: 'tool_search_output',
            call_id: 'c1',
            tools: [{ type: 'namespace', name: 'search_ns', description: '', tools: [] }],
          }],
        },
      },
      async (url, init) => {
        observedUrl = url;
        observedBody = await readBodyJson(init.body);
        return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      },
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && item.value.type === 'response.completed') {
            terminalResponse = item.value.response;
          }
        }
      },
    );

    expect(observedUrl).toBe('https://example.openai.azure.com/openai/v1/responses/compact');
    expect(observedBody).toEqual({
      model: 'gpt-prod',
      instructions: 'keep short',
      input: [{
        type: 'tool_search_output',
        call_id: 'c1',
        tools: [{ type: 'namespace', name: 'search_ns', description: 'Tools in the search_ns namespace.', tools: [] }],
      }],
    });
    expect(terminalResponse).toEqual({ id: 'cmp_1', object: 'response.compaction', output: [] });

    const errRes = await runAzurePipeline(
      'openaiResponses',
      {
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        action: 'compact',
        payload: { input: [{ type: 'message', role: 'user', content: 'hello' }] },
      },
      async () => new Response('{"error":"upstream rejected the request"}', {
        status: 418,
        headers: { 'content-type': 'application/json', 'x-upstream-error': 'compact' },
      }),
    );

    expect(errRes.response.ok).toBe(false);
    if (!errRes.response.ok) {
      expect(errRes.response.error.kind).toBe('raw');
      if (errRes.response.error.kind === 'raw') {
        expect(errRes.response.error.head.status).toBe(418);
        expect(getHeader(errRes.response.error.head.headers, 'x-upstream-error')).toBe('compact');
        expect(errRes.response.error.body).toEqual({
          kind: 'json',
          value: { error: 'upstream rejected the request' },
        });
      }
    }
  });

  test('supports native Azure Anthropic Messages and count_tokens with flat anthropicBeta', async () => {
    const record = azureRecord({
      config: {
        endpoint: 'https://example.services.ai.azure.com/anthropic/v1',
        apiKey: 'az-key',
      },
    });
    const [upstreamModel] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        {
          upstreamModelId: 'claude-prod',
          publicModelId: 'claude-public',
          kind: 'generation',
          endpoints: { anthropicMessages: {} },
        },
      ],
    });
    const seen: Array<{ url: string; xApiKey: string | null; version: string | null; body: Record<string, unknown>; beta: string | null }> = [];
    const fetcher: Fetcher = async (url, init) => {
      const headers = new Headers(init.headers);
      seen.push({
        url,
        xApiKey: headers.get('x-api-key'),
        version: headers.get('anthropic-version'),
        body: await readBodyJson(init.body),
        beta: headers.get('anthropic-beta'),
      });
      if (url.endsWith('/count_tokens')) return jsonResponse({ input_tokens: 10 });
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    };

    await runAzurePipeline(
      'anthropicMessages',
      {
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m'],
      },
      fetcher,
      async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
        }
      },
    );

    const countRes = await runAzurePipeline(
      'anthropicMessagesCountTokens',
      {
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      },
      fetcher,
    );
    expect(countRes.response.ok).toBe(true);
    if (countRes.response.ok) {
      expect(countRes.response.value.body).toEqual({ input_tokens: 10 });
    }

    expect(seen).toEqual([
      {
        url: 'https://example.services.ai.azure.com/anthropic/v1/messages',
        xApiKey: 'az-key',
        version: '2023-06-01',
        body: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }], stream: true, model: 'claude-prod' },
        beta: 'context-1m',
      },
      {
        url: 'https://example.services.ai.azure.com/anthropic/v1/messages/count_tokens',
        xApiKey: 'az-key',
        version: '2023-06-01',
        body: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }], model: 'claude-prod' },
        beta: 'context-1m,advanced-tool-use',
      },
    ]);
  });

  test('openaiImagesEdits posts byte-valued multipart upload with upstream model id and api-version=preview', async () => {
    const record = azureRecord({
      config: {
        endpoint: 'https://example.openai.azure.com/openai/v1',
        apiKey: 'azkey',
      },
    });
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-image-2',
        kind: 'generation',
        endpoints: { openaiImagesEdits: {} },
      }],
    });

    let observedUrl = '';
    let observedForm: FormData | undefined;
    const fetcher: Fetcher = async (url, init) => {
      observedUrl = url;
      observedForm = await new Request(url, {
        method: init.method ?? 'POST',
        headers: init.headers as [string, string][],
        body: await readBodyInit(init.body),
      }).formData();
      return jsonResponse({ data: [{ b64_json: 'x' }], usage: { input_tokens: 3, output_tokens: 4 } });
    };

    const res = await runAzurePipeline(
      'openaiImagesEdits',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: {
          parameters: { prompt: 'replace sky' },
          images: [{
            type: 'upload',
            file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
          }],
        },
      },
      fetcher,
    );

    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head.status).toBe(200);
      expect(isStream(res.response.value.body)).toBe(false);
    }
    expect(observedUrl).toBe('https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
    expect(observedForm?.get('model')).toBe('gpt-image-2');
    expect(observedForm?.get('prompt')).toBe('replace sky');
  });

  test('openaiAudioTranscriptions omits model field and selects deployment path, supporting stream and bytes', async () => {
    const record = azureRecord();
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'transcribe deployment',
        kind: 'transcription',
        endpoints: { openaiAudioTranscriptions: {} },
      }],
    });

    let observedUrl = '';
    let observedForm: FormData | undefined;
    const bytesFetcher: Fetcher = async (url, init) => {
      observedUrl = url;
      observedForm = await new Request(url, {
        method: init.method ?? 'POST',
        headers: init.headers as [string, string][],
        body: await readBodyInit(init.body),
      }).formData();
      return new Response('hello world', { status: 200, headers: { 'content-type': 'text/plain' } });
    };

    const bytesRes = await runAzurePipeline(
      'openaiAudioTranscriptions',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: {
          entries: [
            { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([9, 8]) } },
            { name: 'model', value: 'public-model' },
          ],
        },
      },
      bytesFetcher,
    );

    expect(observedUrl).toBe(
      'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview',
    );
    expect(observedForm?.get('model')).toBeNull();
    expect(bytesRes.response.ok).toBe(true);
    if (bytesRes.response.ok) {
      expect(bytesRes.response.value.body).toEqual({ kind: 'text', text: 'hello world' });
    }

    const events: string[] = [];
    await runAzurePipeline(
      'openaiAudioTranscriptions',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: {
          entries: [
            { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([9, 8]) } },
            { name: 'stream', value: 'true' },
          ],
        },
      },
      async () => sseResponse(
        'event: transcript.text.delta\ndata: {"type":"transcript.text.delta","delta":"hi"}\n\n'
        + 'event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hi"}\n\n',
      ),
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok || !isStream(res.response.value.body)) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && 'type' in item.value.event && typeof item.value.event.type === 'string') {
            events.push(item.value.event.type);
          }
        }
      },
    );
    expect(events).toEqual(['transcript.text.delta', 'transcript.text.done']);
  });

  test('openaiAudioSpeech posts JSON with deployment model to /openai/v1/audio/speech and streams audio or SSE', async () => {
    const record = azureRecord();
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-4o-mini-tts-deploy',
        kind: 'speech',
        endpoints: { openaiAudioSpeech: {} },
      }],
    });
    expect(model?.kind).toBe('speech');

    let observedUrl = '';
    let observedBody: unknown;
    const rawChunks: Uint8Array[] = [];
    await runAzurePipeline(
      'openaiAudioSpeech',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { input: 'Hello Azure', voice: 'alloy', response_format: 'mp3' },
      },
      async (url, init) => {
        observedUrl = url;
        observedBody = JSON.parse(await new Response(await readBodyInit(init.body)).text());
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      },
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && item.value.kind === 'audio') rawChunks.push(item.value.chunk);
        }
      },
    );
    expect(observedUrl).toBe('https://example.openai.azure.com/openai/v1/audio/speech');
    expect(observedBody).toEqual({
      model: 'gpt-4o-mini-tts-deploy',
      input: 'Hello Azure',
      voice: 'alloy',
      response_format: 'mp3',
    });
    expect(rawChunks).toEqual([new Uint8Array([1, 2, 3, 4])]);

    const sseEvents: string[] = [];
    await runAzurePipeline(
      'openaiAudioSpeech',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { input: 'Hello SSE', voice: 'alloy', stream_format: 'sse' },
      },
      async () => sseResponse(
        'event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"AAAA"}\n\n'
        + 'event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{"input_tokens":5,"output_tokens":20,"total_tokens":25}}\n\n',
      ),
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && item.value.kind === 'sse' && 'type' in item.value.event && typeof item.value.event.type === 'string') {
            sseEvents.push(item.value.event.type);
          }
        }
      },
    );
    expect(sseEvents).toEqual(['speech.audio.delta', 'speech.audio.done']);
  });

  test('decision decodes canonical System One response preserving raw numbers against the resource root', async () => {
    const record = azureRecord({
      config: {
        endpoint: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1',
        apiKey: 'az-key',
      },
    });
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'Microsoft-Decision-1',
        kind: 'decision',
        endpoints: { decision: {} },
      }],
    });
    let observedUrl = '';
    const rawBody = '{"answers":{"ok":{"type":"noul","noul":1.0}}}';

    const res = await runAzurePipeline(
      'decision',
      {
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: parseDecisionRequest('typesafe-systemone', {
          model: 'Microsoft-Decision-1',
          state: 'evidence',
          questions: { ok: { type: 'noul', instructions: 'Is it ok?' } },
        }).request,
      },
      async url => {
        observedUrl = url;
        return new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    );

    expect(observedUrl).toBe('https://example.services.ai.azure.com/v1/systemone');
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head.status).toBe(200);
      expect(JSON.stringify(res.response.value.body.raw)).toBe(rawBody);
      expect(res.response.value.body.answers).toHaveLength(1);
      expect(res.response.value.body.answers[0]).toMatchObject({ type: 'noul', name: 'ok' });
    }
  });

  test('openaiCompletions supports stream and json responses, and openaiImagesGenerations appends api-version=preview', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-prod',
        kind: 'generation',
        endpoints: { openaiCompletions: {}, openaiImagesGenerations: {} },
      }],
    });

    const jsonCompletion = await runAzurePipeline(
      'openaiCompletions',
      { upstream: snapshot, model: model!, payload: { prompt: 'hi' } },
      async () => jsonResponse({ id: 'cmpl-1', object: 'text_completion', created: 1, model: 'gpt-prod', choices: [] }),
    );
    expect(jsonCompletion.response.ok && !isStream(jsonCompletion.response.value.body)).toBe(true);

    const streamChunks: string[] = [];
    await runAzurePipeline(
      'openaiCompletions',
      { upstream: snapshot, model: model!, payload: { prompt: 'hi', stream: true } },
      async () => sseResponse(
        'data: {"id":"cmpl-1","object":"text_completion","created":1,"model":"gpt-prod","choices":[{"index":0,"text":"ok","finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n',
      ),
      async (res, host) => {
        expect(res.response.ok && isStream(res.response.value.body)).toBe(true);
        if (!res.response.ok || !isStream(res.response.value.body)) return;
        for await (const item of host.open(res.response.value.body)) {
          expect(item.ok).toBe(true);
          if (item.ok && 'choices' in item.value) streamChunks.push(item.value.choices[0]?.text ?? '');
        }
      },
    );
    expect(streamChunks).toEqual(['ok']);

    let imageUrl = '';
    const imageRes = await runAzurePipeline(
      'openaiImagesGenerations',
      { upstream: snapshot, model: model!, payload: { prompt: 'sun' } },
      async url => {
        imageUrl = url;
        return jsonResponse({ created: 1, data: [] });
      },
    );
    expect(imageUrl).toBe('https://example.openai.azure.com/openai/v1/images/generations?api-version=preview');
    expect(imageRes.response.ok).toBe(true);
    if (imageRes.response.ok) {
      expect(imageRes.response.value.body).toEqual({ created: 1, data: [] });
    }
  });

  test('openaiResponses chains stored turns scoped by endpoint URL (preserving across API key rotation) with 30-day retention unless force-false', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const baseConfig = record.config as Record<string, unknown>;
    const rotatedKeySnapshot = toUpstreamSnapshot(azureRecord({
      config: { ...baseConfig, apiKey: 'azure-rotated-key-2' },
    }));
    const otherEndpointSnapshot = toUpstreamSnapshot(azureRecord({
      config: { ...baseConfig, endpoint: 'https://other.openai.azure.com' },
    }));
    const [model] = await azureUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });
    const storeFalseModel: UpstreamModel = {
      ...model!,
      options: { ...model!.options, openaiResponsesStore: 'force-false' },
    };

    const rows = new Map<string, { prefixHash: string; responseId: string; expiresAt: number }>();
    const sessionStore: NonNullable<UpstreamServices['responsesSession']> = {
      prefixHasher: stubIncrementalByteHasher('azure-test-secret'),
      lookupLongestPrefix: async (_upstreamId, hashes, nowMs) => {
        for (const h of hashes) {
          const row = rows.get(h);
          if (row !== undefined && row.expiresAt > nowMs) return row;
        }
        return null;
      },
      upsert: async rec => {
        rows.set(rec.prefixHash, { prefixHash: rec.prefixHash, responseId: rec.responseId, expiresAt: rec.expiresAt });
      },
      deleteAncestors: async () => 0,
    };

    const wireBodies: Record<string, unknown>[] = [];
    const fetcher: Fetcher = async (_url, init) => {
      wireBodies.push(await readBodyJson(init?.body));
      const n = wireBodies.length;
      const msg = {
        type: 'message',
        id: `msg_az_${n}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: `Reply ${n}`, annotations: [] }],
      };
      return sseResponse(
        'event: response.completed\n'
        + `data: ${JSON.stringify({
          type: 'response.completed',
          sequence_number: 0,
          response: {
            id: `resp_az_${n}`,
            object: 'response',
            model: 'gpt-prod',
            status: 'completed',
            output: [msg],
            error: null,
            incomplete_details: null,
          },
        })}\n\n`,
      );
    };
    const drain = async (res: OperationResponse<'openaiResponses'>, host: HostScope) => {
      if (res.response.ok) {
        for await (const _item of host.open(res.response.value.body)) { /* drain */ }
      }
    };

    const beforeMs = Date.now();
    await runAzurePipeline(
      'openaiResponses',
      { upstream: snapshot, model: model!, action: 'generate', payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] } },
      fetcher,
      drain,
      sessionStore,
    );
    expect(rows.size).toBe(1);
    const stored = [...rows.values()][0]!;
    const expectedMinExpiry = beforeMs + 30 * 24 * 60 * 60 * 1000 - 60_000;
    expect(stored.expiresAt).toBeGreaterThanOrEqual(expectedMinExpiry);

    // Rotating the Azure API key on the same endpoint URL keeps hitting stored state.
    await runAzurePipeline(
      'openaiResponses',
      {
        upstream: rotatedKeySnapshot,
        model: model!,
        action: 'generate',
        payload: {
          input: [
            { type: 'message', role: 'user', content: 'hi' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'next' },
          ],
        },
      },
      fetcher,
      drain,
      sessionStore,
    );
    expect(wireBodies[1]!.previous_response_id).toBe('resp_az_1');
    expect(wireBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'next' }]);

    // Switching Azure endpoint URL isolates the scope key cleanly.
    await runAzurePipeline(
      'openaiResponses',
      {
        upstream: otherEndpointSnapshot,
        model: model!,
        action: 'generate',
        payload: {
          input: [
            { type: 'message', role: 'user', content: 'hi' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'other endpoint' },
          ],
        },
      },
      fetcher,
      drain,
      sessionStore,
    );
    expect(wireBodies[2]!.previous_response_id).toBeUndefined();

    const sizeBeforeDisabled = rows.size;
    await runAzurePipeline(
      'openaiResponses',
      {
        upstream: snapshot,
        model: storeFalseModel,
        action: 'generate',
        payload: {
          input: [
            { type: 'message', role: 'user', content: 'hi' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'disabled turn' },
          ],
        },
      },
      fetcher,
      drain,
      sessionStore,
    );
    expect(wireBodies[3]!.previous_response_id).toBeUndefined();
    expect(rows.size).toBe(sizeBeforeDisabled);
  });
});
