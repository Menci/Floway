import { describe, expect, test } from 'vitest';

import { azureUpstreamPlugin, parseAzureUpstreamConfig } from '../src/index.ts';
import { anthropicHeaders, openAiHeaders } from '../src/pipelines/index.ts';
import {
  compile,
  createHostScope,
  getHeader,
  isSecret,
  type HostScope,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import {
  jsonResponse,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  hasFlag,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamModelConfig,
  type UpstreamOp,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamServices,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

const defaultAzureModels: UpstreamModelConfig[] = [
  {
    upstreamModelId: 'gpt-prod',
    publicModelId: 'gpt-public',
    kind: 'chat',
    endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
    display_name: 'GPT Public',
    limits: { max_context_window_tokens: 128000 },
  },
  {
    upstreamModelId: 'gpt-small',
    publicModelId: ' ',
    kind: 'chat',
    endpoints: { openaiChatCompletions: {} },
  },
];

const azureRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => {
  const config = {
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-key',
  };
  const { config: overrideConfig, ...rest } = overrides;

  return {
    id: 'up_azure',
    kind: 'azure',
    name: 'Azure Resource',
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
    ...rest,
    config: overrideConfig ?? config,
  };
};

const runAzurePipeline = async <Op extends UpstreamOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: UpstreamPipelineResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineResponse<Op>> => {
  const pipeline = azureUpstreamPlugin.pipelines[op];
  expect(pipeline).toBeDefined();
  const compiled = compile(pipeline!);
  const bgTasks: Promise<unknown>[] = [];
  const controller = new AbortController();
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  const services: UpstreamServices = stubUpstreamServices({ fetcher: () => fetcher });

  let call: Promise<UpstreamPipelineResponse<Op>> | null = null;
  let res!: UpstreamPipelineResponse<Op>;
  let completed = false;
  try {
    call = host.run(compiled, req, services);
    res = await call;
    if (onResponse !== undefined) await onResponse(res, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve original test failure.
      }
    }
  }
  const background = await Promise.allSettled(bgTasks);
  expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  return res;
};

describe('azureUpstreamPlugin', () => {
  test('projects configured models into upstream models with array enabledFlags', async () => {
    const record = azureRecord({ flagOverrides: { 'vendor-qwen': true } });
    const models = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });

    expect(Array.isArray(models[0]?.enabledFlags)).toBe(true);
    expect(hasFlag(models[0]!, 'vendor-qwen')).toBe(true);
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

  test('sends upstream model ids, api-key headers, drops arbitrary inbound headers, and fills empty namespace descriptions', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });
    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const inboundHeaders: HttpHeaders = [['x-client-leak', 'must-not-forward']];

    const fetcher: Fetcher = async (url, init) => {
      const headers = new Headers(init.headers);
      const body = JSON.parse(await new Response(init.body).text()) as Record<string, unknown>;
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
        'http.headers': inboundHeaders,
        upstream: snapshot,
        model: upstreamModel!,
        payload: { model: 'gpt-public', messages: [{ role: 'user', content: 'hello' }] },
      },
      fetcher,
      async (res, host) => {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          expect(item.ok).toBe(true);
        }
      },
    );
    expect('usageModelKey' in chatRes).toBe(false);

    await runAzurePipeline(
      'openaiResponses',
      {
        'http.headers': inboundHeaders,
        upstream: snapshot,
        model: upstreamModel!,
        payload: {
          model: 'gpt-public',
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
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          expect(item.ok).toBe(true);
        }
      },
    );

    const embRes = await runAzurePipeline(
      'openaiEmbeddings',
      {
        'http.headers': inboundHeaders,
        upstream: snapshot,
        model: upstreamModel!,
        payload: { model: 'gpt-public', input: 'hello' },
      },
      fetcher,
    );
    expect(embRes.outcome).toEqual({
      kind: 'result',
      value: { object: 'list', data: [], model: 'gpt-prod' },
    });

    expect(seen.map(item => item.url)).toEqual([
      'https://example.openai.azure.com/openai/v1/chat/completions',
      'https://example.openai.azure.com/openai/v1/responses',
      'https://example.openai.azure.com/openai/v1/embeddings',
    ]);
    expect(seen.map(item => item.body.model)).toEqual(['gpt-prod', 'gpt-prod', 'gpt-prod']);
    for (const item of seen) {
      expect(item.headers.get('api-key')).toBe('az-key');
      expect(item.headers.get('x-client-leak')).toBeNull();
    }
    const responsesInput = (seen[1]!.body.input as Array<{ tools: Array<{ description: string }> }>)[0]!;
    expect(responsesInput.tools[0]!.description).toBe('Tools in the functions namespace.');
  });

  test('passes expectedChoices from payload.n to decodeOpenAIChatCompletionsStream', async () => {
    const record = azureRecord();
    const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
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
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { model: 'gpt-public', messages: [{ role: 'user', content: 'hi' }], n: 2 },
      },
      fetcher,
      async (res, host) => {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          if (!item.ok) errors.push(item.error.kind);
        }
      },
    );
    expect(errors).toEqual(['incomplete']);
  });

  test('preserves compact upstream errors through the OpenAI Responses pipeline', async () => {
    const record = azureRecord();
    const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultAzureModels,
    });
    const fetcher: Fetcher = async () => new Response('{"error":"upstream rejected the request"}', {
      status: 418,
      headers: { 'content-type': 'application/json', 'x-upstream-error': 'compact' },
    });

    const res = await runAzurePipeline(
      'openaiResponsesCompact',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { model: 'gpt-public', input: [{ type: 'message', role: 'user', content: 'hello' }] },
      },
      fetcher,
    );

    expect(res.http?.status).toBe(418);
    expect(getHeader(res.http!.headers, 'x-upstream-error')).toBe('compact');
    expect(res.outcome.kind).toBe('error');
    if (res.outcome.kind === 'error') {
      expect(res.outcome.error.source).toBe('upstream');
      expect(res.outcome.error.status).toBe(418);
      expect(textDecoder.decode(res.outcome.error.body ?? new Uint8Array())).toBe(
        '{"error":"upstream rejected the request"}',
      );
    }
  });

  test('supports native Azure Anthropic Messages and count_tokens omitting usageModelKey', async () => {
    const record = azureRecord({
      config: {
        endpoint: 'https://example.services.ai.azure.com/anthropic/v1',
        apiKey: 'az-key',
      },
    });
    const [upstreamModel] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        {
          upstreamModelId: 'claude-prod',
          publicModelId: 'claude-public',
          kind: 'chat',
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
        body: JSON.parse(await new Response(init.body).text()) as Record<string, unknown>,
        beta: headers.get('anthropic-beta'),
      });
      if (url.endsWith('/count_tokens')) return jsonResponse({ input_tokens: 10 });
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    };

    const messagesRes = await runAzurePipeline(
      'anthropicMessages',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: {
          body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
          anthropicBeta: ['context-1m'],
        },
      },
      fetcher,
      async (res, host) => {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          expect(item.ok).toBe(true);
        }
      },
    );
    expect('usageModelKey' in messagesRes).toBe(false);

    const countRes = await runAzurePipeline(
      'anthropicMessagesCountTokens',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: {
          body: { model: 'claude-public', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
          anthropicBeta: ['context-1m', 'advanced-tool-use'],
        },
      },
      fetcher,
    );
    expect(countRes.outcome).toEqual({ kind: 'result', value: { input_tokens: 10 } });
    expect('usageModelKey' in countRes).toBe(false);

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
    const [model] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-image-2',
        kind: 'image',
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
        body: init.body as BodyInit,
      }).formData();
      return jsonResponse({ data: [{ b64_json: 'x' }], usage: { input_tokens: 3, output_tokens: 4 } });
    };

    const res = await runAzurePipeline(
      'openaiImagesEdits',
      {
        'http.headers': [],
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

    expect(res.http?.status).toBe(200);
    expect(res.outcome.kind).toBe('result');
    expect(observedUrl).toBe('https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
    expect(observedForm?.get('model')).toBe('gpt-image-2');
    expect(observedForm?.get('prompt')).toBe('replace sky');
  });

  test('openaiAudioTranscriptions omits model field and selects deployment path, supporting stream and bytes', async () => {
    const record = azureRecord();
    const [model] = await azureUpstreamPlugin.getModels(record, {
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
        body: init.body as BodyInit,
      }).formData();
      return new Response('hello world', { status: 200, headers: { 'content-type': 'text/plain' } });
    };

    const bytesRes = await runAzurePipeline(
      'openaiAudioTranscriptions',
      {
        'http.headers': [],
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
    expect(bytesRes.outcome.kind).toBe('result');
    if (bytesRes.outcome.kind === 'result') {
      expect(bytesRes.outcome.value).toBeInstanceOf(Uint8Array);
      expect(textDecoder.decode(bytesRes.outcome.value)).toBe('hello world');
    }

    const events: string[] = [];
    await runAzurePipeline(
      'openaiAudioTranscriptions',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: {
          entries: [{ name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([9, 8]) } }],
        },
      },
      async () => sseResponse(
        'event: transcript.text.delta\ndata: {"type":"transcript.text.delta","delta":"hi"}\n\n'
        + 'event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hi"}\n\n',
      ),
      async (res, host) => {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          expect(item.ok).toBe(true);
          if (item.ok) events.push(item.value.event.type);
        }
      },
    );
    expect(events).toEqual(['transcript.text.delta', 'transcript.text.done']);
  });

  test('decision returns raw Uint8Array bytes against the resource root', async () => {
    const record = azureRecord({
      config: {
        endpoint: 'https://example.services.ai.azure.com/api/projects/prod/openai/v1',
        apiKey: 'az-key',
      },
    });
    const [model] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'Microsoft-Decision-1',
        kind: 'decision',
        endpoints: { decision: {} },
      }],
    });
    let observedUrl = '';
    const rawBody = '{"answers":[{"type":"noul","name":"ok","noul":1.0}]}';

    const res = await runAzurePipeline(
      'decision',
      {
        'http.headers': [],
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
    expect(res.outcome.kind).toBe('result');
    if (res.outcome.kind === 'result') {
      expect(res.outcome.value).toBeInstanceOf(Uint8Array);
      expect(textDecoder.decode(res.outcome.value)).toBe(rawBody);
    }
  });

  test('wraps Azure OpenAI api-key and Anthropic x-api-key in Secret while keeping protocol headers plain', () => {
    const config = parseAzureUpstreamConfig({
      endpoint: 'https://example.openai.azure.com',
      apiKey: 'az-secret-key',
    });

    const oai = openAiHeaders(config);
    const oaiKey = oai.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(oaiKey)).toBe(true);
    expect(unwrapSecret(oaiKey!)).toBe('az-secret-key');
    expect(getHeader(oai, 'content-type')).toBe('application/json');

    const ant = anthropicHeaders(config, ['context-1m']);
    const antKey = ant.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(antKey)).toBe(true);
    expect(unwrapSecret(antKey!)).toBe('az-secret-key');
    expect(getHeader(ant, 'anthropic-version')).toBeDefined();
    expect(getHeader(ant, 'anthropic-beta')).toBe('context-1m');
  });

  test('openaiCompletions supports stream and json responses, and openaiImagesGenerations appends api-version=preview', async () => {
    const record = azureRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await azureUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [{
        upstreamModelId: 'gpt-prod',
        kind: 'chat',
        endpoints: { openaiCompletions: {}, openaiImagesGenerations: {} },
      }],
    });

    const jsonCompletion = await runAzurePipeline(
      'openaiCompletions',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-prod', prompt: 'hi' } },
      async () => jsonResponse({ id: 'cmpl-1', object: 'text_completion', created: 1, model: 'gpt-prod', choices: [] }),
    );
    expect(jsonCompletion.outcome.kind).toBe('result');

    const streamChunks: string[] = [];
    await runAzurePipeline(
      'openaiCompletions',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-prod', prompt: 'hi', stream: true } },
      async () => sseResponse(
        'data: {"id":"cmpl-1","object":"text_completion","created":1,"model":"gpt-prod","choices":[{"index":0,"text":"ok","finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n',
      ),
      async (res, host) => {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') return;
        for await (const item of host.open(res.outcome.stream)) {
          expect(item.ok).toBe(true);
          if (item.ok && 'choices' in item.value) streamChunks.push(item.value.choices[0]?.text ?? '');
        }
      },
    );
    expect(streamChunks).toEqual(['ok']);

    let imageUrl = '';
    const imageRes = await runAzurePipeline(
      'openaiImagesGenerations',
      { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-prod', prompt: 'sun' } },
      async url => {
        imageUrl = url;
        return jsonResponse({ created: 1, data: [] });
      },
    );
    expect(imageUrl).toBe('https://example.openai.azure.com/openai/v1/images/generations?api-version=preview');
    expect(imageRes.outcome).toEqual({ kind: 'result', value: { created: 1, data: [] } });
  });
});
