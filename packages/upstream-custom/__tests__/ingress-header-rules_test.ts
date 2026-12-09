import { describe, expect, test } from 'vitest';

import { parseCustomUpstreamConfig, type CustomIngressHeaderRule } from '../src/config.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import { filterCustomIngressHeadersStage } from '../src/pipelines/common/stages/filter-ingress-headers.ts';
import { resolveCustomHeaders } from '../src/pipelines/index.ts';
import { customBaseSpace } from '../src/pipelines/space.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import {
  compile,
  createHostScope,
  getHeader,
  isSecret,
  isStream,
  required,
  type HostScope,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import { parseRerankRequest } from '@floway-dev/protocols/rerank';
import { jsonResponse, sseResponse } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamModelConfig,
  type UpstreamOp,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamServices } from '@floway-dev/upstream/testing';

const HEADER = 'x-route';

const buildCustomUpstream = (ingressHeadersRules: CustomIngressHeaderRule[]): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules,
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
});

const CHAT_MODEL: UpstreamModelConfig[] = [{ upstreamModelId: 'chat', kind: 'chat', endpoints: { openaiChatCompletions: {} } }];

const RULES: Record<string, CustomIngressHeaderRule[]> = {
  passthrough: [{ key: HEADER, value: null }],
  'passthrough after a value': [{ key: HEADER, value: 'one' }, { key: HEADER, value: null }],
  'empty beside a value': [{ key: HEADER, value: '' }, { key: HEADER, value: 'one' }],
};

const INBOUND: Record<string, HttpHeaders> = {
  'client sends nothing': [['x-blocked', 'drop-me']],
  'client sends two values': [[HEADER, 'client-a'], [HEADER, 'client-b'], ['x-blocked', 'drop-me']],
};

const EXPECTED: Record<string, Record<string, string[]>> = {
  passthrough: {
    'client sends nothing': [],
    'client sends two values': ['client-a', 'client-b'],
  },
  'passthrough after a value': {
    'client sends nothing': ['one'],
    'client sends two values': ['one', 'client-a', 'client-b'],
  },
  'empty beside a value': {
    'client sends nothing': ['', 'one'],
    'client sends two values': ['', 'one'],
  },
};

const runCustomPipeline = async <Op extends UpstreamOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: UpstreamPipelineResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineResponse<Op>> => {
  const compiled = compile(customUpstreamPlugin.pipelines[op]!);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  let call: Promise<UpstreamPipelineResponse<Op>> | null = null;
  let res!: UpstreamPipelineResponse<Op>;
  let completed = false;
  try {
    call = host.run(compiled, req, stubUpstreamServices({ inferenceFetcher: () => fetcher }));
    res = await call;
    if (onResponse !== undefined) await onResponse(res, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) host.close();
    else {
      try {
        host.close();
      } catch {
        // Preserve original failure.
      }
    }
  }
  await Promise.allSettled(bgTasks);
  return res;
};

const upstreamLines = async (rules: CustomIngressHeaderRule[], inbound: HttpHeaders): Promise<[string, string][]> => {
  const record = buildCustomUpstream(rules);
  const [model] = await customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: CHAT_MODEL,
  });
  let observed: [string, string][] | undefined;

  await runCustomPipeline(
    'openaiChatCompletions',
    {
      'inbound.headers': inbound,
      upstream: toUpstreamSnapshot(record),
      model: model!,
      payload: { model: 'chat', messages: [] },
    },
    async (_url, init) => {
      observed = init.headers as [string, string][];
      return sseResponse('data: [DONE]\n\n');
    },
    async (res, host) => {
      if (res.response.ok) {
        for await (const _item of host.open(res.response.value)) { /* drain */ }
      }
    },
  );

  expect(observed).toBeDefined();
  return observed!;
};

const valuesFor = (lines: readonly (readonly [string, string])[], name: string): string[] =>
  lines.flatMap(([candidate, value]) => candidate.toLowerCase() === name ? [value] : []);

describe('custom ingress header rules', () => {
  for (const [ruleName, rules] of Object.entries(RULES)) {
    for (const [clientName, inbound] of Object.entries(INBOUND)) {
      test(`${ruleName}: ${clientName}`, async () => {
        const lines = await upstreamLines(rules, inbound);

        expect(valuesFor(lines, HEADER)).toEqual(EXPECTED[ruleName]![clientName]);
        expect(valuesFor(lines, 'x-blocked')).toEqual([]);
      });
    }
  }

  test('filterCustomIngressHeadersStage admits only passthrough rules and drops configured-only and unconfigured headers', async () => {
    expect(filterCustomIngressHeadersStage.name).toBe('custom:filter-ingress-headers');
    const record = buildCustomUpstream([
      { key: HEADER, value: null },
      { key: HEADER, value: 'one' },
      { key: 'x-configured', value: 'two' },
      { key: 'x-configured', value: 'three' },
    ]);
    let forwardedHeaders: HttpHeaders = [];

    await runStepStageContract({
      space: customBaseSpace,
      stage: filterCustomIngressHeadersStage,
      requestSpec: { 'inbound.headers': required, 'custom.config': required },
      responseSpec: { 'http.head': required },
      childRequestSpec: { 'inbound.headers': required },
      childResponseSpec: { 'http.head': required },
      request: {
        'inbound.headers': [
          ['X-Route', 'from-client'],
          ['x-configured', 'client-spoof'],
          ['x-other', 'drop'],
        ],
        'custom.config': parseCustomUpstreamConfig(record.config),
      },
      services: stubUpstreamServices(),
      next: async req => {
        forwardedHeaders = req['inbound.headers'];
        return { 'http.head': null };
      },
    });

    expect(forwardedHeaders).toEqual([['X-Route', 'from-client']]);
  });

  test('wraps apiKey in Secret while keeping operator-configured custom header values plain', () => {
    const config = parseCustomUpstreamConfig({
      baseUrl: 'https://custom.example.com',
      apiKey: 'sk-secret-key',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [{ key: 'x-operator-tag', value: 'plain-value' }],
    });

    const bearerHeaders = resolveCustomHeaders(config, 'bearer', []);
    const authValue = bearerHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    const customValue = getHeader(bearerHeaders, 'x-operator-tag');
    expect(isSecret(authValue)).toBe(true);
    expect(unwrapSecret(authValue!)).toBe('Bearer sk-secret-key');
    expect(customValue).toBe('plain-value');

    const anthropicHeaders = resolveCustomHeaders(config, 'x-api-key', []);
    expect(isSecret(anthropicHeaders.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1])).toBe(true);

    const geminiHeaders = resolveCustomHeaders(config, 'x-goog-api-key', []);
    expect(isSecret(geminiHeaders.find(([name]) => name.toLowerCase() === 'x-goog-api-key')?.[1])).toBe(true);
  });

  test('every custom endpoint resolves the same ingress header rules', async () => {
    const rules: CustomIngressHeaderRule[] = [
      { key: HEADER, value: null },
      { key: HEADER, value: 'appended' },
    ];
    const record = buildCustomUpstream(rules);
    const snapshot = toUpstreamSnapshot(record);
    const allEndpointModels: UpstreamModelConfig[] = [
      {
        upstreamModelId: 'chat',
        kind: 'chat',
        endpoints: {
          openaiAudioTranscriptions: {},
          openaiChatCompletions: {},
          openaiCompletions: {},
          openaiEmbeddings: {},
          openaiImagesEdits: {},
          openaiImagesGenerations: {},
          anthropicMessages: {},
          openaiResponses: {},
          geminiGenerateContent: {},
        },
      },
      { upstreamModelId: 'reranker', kind: 'rerank', endpoints: { rerank: {} }, rerankTarget: { protocol: 'cohere-v2' } },
      { upstreamModelId: 'decider', kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'typesafe-systemone' } },
    ];
    const models = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: allEndpointModels,
    });
    const model = models.find(candidate => candidate.upstreamModelId === 'chat')!;
    const rerankModel = models.find(candidate => candidate.kind === 'rerank')!;
    const decisionModel = models.find(candidate => candidate.kind === 'decision')!;

    const observed: Record<string, string | null> = {};
    const fetcher: Fetcher = async (url, init) => {
      const { pathname } = new URL(url);
      observed[pathname] = new Headers(init.headers).get(HEADER);
      if (pathname === '/v1/chat/completions') return sseResponse('data: [DONE]\n\n');
      if (pathname === '/v1/responses') return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r","object":"response","created_at":1,"status":"completed","model":"chat","output":[]}}\n\n');
      if (pathname === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (pathname.endsWith(':streamGenerateContent')) return sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
      return jsonResponse({});
    };

    const inbound: HttpHeaders = [[HEADER, 'client-a'], ['x-unconfigured', 'drop']];
    const drain = async <Op extends UpstreamOp>(res: UpstreamPipelineResponse<Op>, host: HostScope) => {
      if (res.response.ok && isStream(res.response.value)) {
        for await (const _item of host.open(res.response.value)) { /* drain */ }
      }
    };
    const messagesPayload = { body: { model: 'chat', max_tokens: 10, messages: [{ role: 'user' as const, content: 'hi' }] }, anthropicBeta: [] };

    await runCustomPipeline('alphaSearch', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { query: 'hi' } }, fetcher);
    await runCustomPipeline('openaiChatCompletions', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', messages: [] } }, fetcher, drain);
    await runCustomPipeline('openaiCompletions', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', prompt: 'hi' } }, fetcher);
    await runCustomPipeline('openaiResponses', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', input: [] } }, fetcher, drain);
    await runCustomPipeline('openaiResponsesCompact', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', input: [] } }, fetcher);
    await runCustomPipeline('anthropicMessages', { 'inbound.headers': inbound, upstream: snapshot, model, payload: messagesPayload }, fetcher, drain);
    await runCustomPipeline('anthropicMessagesCountTokens', { 'inbound.headers': inbound, upstream: snapshot, model, payload: messagesPayload }, fetcher);
    await runCustomPipeline('geminiGenerateContent', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { contents: [] } }, fetcher, drain);
    await runCustomPipeline('geminiGenerateContentCountTokens', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { contents: [] } }, fetcher);
    await runCustomPipeline('openaiEmbeddings', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', input: 'hi' } }, fetcher);
    await runCustomPipeline('openaiImagesGenerations', { 'inbound.headers': inbound, upstream: snapshot, model, payload: { model: 'chat', prompt: 'hi' } }, fetcher);
    await runCustomPipeline('openaiImagesEdits', {
      'inbound.headers': inbound,
      upstream: snapshot,
      model,
      payload: {
        parameters: { prompt: 'hi' },
        images: [{ type: 'upload', file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1]) } }],
      },
    }, fetcher);
    await runCustomPipeline('openaiAudioTranscriptions', {
      'inbound.headers': inbound,
      upstream: snapshot,
      model,
      payload: {
        entries: [{ name: 'file', value: { name: 'voice.ogg', mediaType: 'audio/ogg', bytes: new Uint8Array([1]) } }],
      },
    }, fetcher);
    await runCustomPipeline('rerank', {
      'inbound.headers': inbound,
      upstream: snapshot,
      model: rerankModel,
      payload: parseRerankRequest('cohere-v1', { model: 'reranker', query: 'query', documents: ['one'] }).request,
    }, fetcher);
    await runCustomPipeline('decision', {
      'inbound.headers': inbound,
      upstream: snapshot,
      model: decisionModel,
      payload: parseDecisionRequest('typesafe-systemone', {
        model: 'decider',
        state: 'evidence',
        questions: { ok: { type: 'noul', instructions: 'ok?' } },
      }).request,
    }, fetcher);

    expect(observed).toEqual({
      '/v1/alpha/search': 'client-a, appended',
      '/v1/audio/transcriptions': 'client-a, appended',
      '/v1/chat/completions': 'client-a, appended',
      '/v1/completions': 'client-a, appended',
      '/v1/embeddings': 'client-a, appended',
      '/v1/images/edits': 'client-a, appended',
      '/v1/images/generations': 'client-a, appended',
      '/v1/messages': 'client-a, appended',
      '/v1/messages/count_tokens': 'client-a, appended',
      '/v1/responses': 'client-a, appended',
      '/v1/responses/compact': 'client-a, appended',
      '/v1beta/models/chat:streamGenerateContent': 'client-a, appended',
      '/v1beta/models/chat:countTokens': 'client-a, appended',
      '/v2/rerank': 'client-a, appended',
      '/v1/systemone': 'client-a, appended',
    });
  });
});
