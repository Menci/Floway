import { describe, expect, test } from 'vitest';

import type { CustomIngressHeaderRule } from '../src/config.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import {
  isStream,
  type HostScope,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { jsonResponse, runPipeline, sseResponse } from '@floway-dev/test-utils';
import { parseDecisionRequest } from '@floway-dev/translate/decision';
import { parseRerankRequest } from '@floway-dev/translate/rerank';
import {
  toUpstreamSnapshot,
  type UpstreamModelConfig,
  type ProtocolOp,
  type OperationResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamServices, type UpstreamPipelineRequest } from '@floway-dev/upstream/testing';

const HEADER = 'x-route';

const buildCustomUpstream = (ingressHeadersRules: CustomIngressHeaderRule[]): UpstreamRecord & { readonly version: number } => ({
  id: 'up_custom',
  kind: 'custom',
  version: 1,
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  optionOverrides: {},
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

const CHAT_MODEL: UpstreamModelConfig[] = [{ upstreamModelId: 'chat', kind: 'generation', endpoints: { openaiChatCompletions: {} } }];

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

const runCustomPipeline = async <Op extends ProtocolOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: OperationResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<OperationResponse<Op>> => {
  const result = await runPipeline(
    customUpstreamRegistration.pipelines[op]!,
    req,
    stubUpstreamServices({ http: { fetcher: () => fetcher } }),
    onResponse === undefined ? {} : { onResponse },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result.response;
};

const upstreamLines = async (rules: CustomIngressHeaderRule[], inbound: HttpHeaders): Promise<[string, string][]> => {
  const record = buildCustomUpstream(rules);
  const [model] = await customUpstreamRegistration.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: CHAT_MODEL,
  });
  let observed: [string, string][] | undefined;

  await runCustomPipeline(
    'openaiChatCompletions',
    {
      'inbound.http.headers': inbound,
      upstream: toUpstreamSnapshot(record),
      model: model!,
      payload: { messages: [] },
    },
    async (_url, init) => {
      observed = init.headers as [string, string][];
      return sseResponse('data: [DONE]\n\n');
    },
    async (res, host) => {
      if (res.response.ok) {
        for await (const _item of host.open(res.response.value.body)) { /* drain */ }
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
        kind: 'generation',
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
    const models = await customUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: allEndpointModels,
    });
    const model = models.find(candidate => candidate.upstreamModelId === 'chat')!;
    const rerankModel = models.find(candidate => candidate.kind === 'rerank')!;
    const decisionModel = models.find(candidate => candidate.kind === 'decision')!;

    const observed: Record<string, string[]> = {};
    const fetcher: Fetcher = async (url, init) => {
      const { pathname } = new URL(url);
      observed[pathname] = valuesFor(init.headers as [string, string][], HEADER);
      if (pathname === '/v1/chat/completions') return sseResponse('data: [DONE]\n\n');
      if (pathname === '/v1/responses') return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r","object":"response","created_at":1,"status":"completed","model":"chat","output":[]}}\n\n');
      if (pathname === '/v1/responses/compact') return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      if (pathname === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (pathname.endsWith(':streamGenerateContent')) return sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
      if (pathname === '/v2/rerank') return jsonResponse({ results: [] });
      if (pathname === '/v1/systemone') return jsonResponse({ answers: { ok: { type: 'noul', noul: 1 } } });
      return jsonResponse({});
    };

    const inbound: HttpHeaders = [[HEADER, 'client-a'], ['x-unconfigured', 'drop']];
    const drain = async <Op extends ProtocolOp>(res: OperationResponse<Op>, host: HostScope) => {
      if (res.response.ok && isStream(res.response.value.body)) {
        for await (const _item of host.open(res.response.value.body)) { /* drain */ }
      }
    };
    const anthropicPayload = { max_tokens: 10, messages: [{ role: 'user' as const, content: 'hi' }] };

    await runCustomPipeline('alphaSearch', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { query: 'hi' } }, fetcher);
    await runCustomPipeline('openaiChatCompletions', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { messages: [] } }, fetcher, drain);
    await runCustomPipeline('openaiCompletions', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { prompt: 'hi' } }, fetcher);
    await runCustomPipeline('openaiResponses', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { input: [] }, action: 'generate' }, fetcher, drain);
    await runCustomPipeline('openaiResponses', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { input: [] }, action: 'compact' }, fetcher, drain);
    await runCustomPipeline('anthropicMessages', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: anthropicPayload, anthropicBeta: [] }, fetcher, drain);
    await runCustomPipeline('anthropicMessagesCountTokens', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: anthropicPayload, anthropicBeta: [] }, fetcher);
    await runCustomPipeline('geminiGenerateContent', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { contents: [] } }, fetcher, drain);
    await runCustomPipeline('geminiGenerateContentCountTokens', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { contents: [] } }, fetcher);
    await runCustomPipeline('openaiEmbeddings', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { input: 'hi' } }, fetcher);
    await runCustomPipeline('openaiImagesGenerations', { 'inbound.http.headers': inbound, upstream: snapshot, model, payload: { prompt: 'hi' } }, fetcher);
    await runCustomPipeline('openaiImagesEdits', {
      'inbound.http.headers': inbound,
      upstream: snapshot,
      model,
      payload: {
        parameters: { prompt: 'hi' },
        images: [{ type: 'upload', file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1]) } }],
      },
    }, fetcher);
    await runCustomPipeline('openaiAudioTranscriptions', {
      'inbound.http.headers': inbound,
      upstream: snapshot,
      model,
      payload: {
        entries: [{ name: 'file', value: { name: 'voice.ogg', mediaType: 'audio/ogg', bytes: new Uint8Array([1]) } }],
      },
    }, fetcher);
    await runCustomPipeline('rerank', {
      'inbound.http.headers': inbound,
      upstream: snapshot,
      model: rerankModel,
      payload: parseRerankRequest('cohere-v1', { model: 'reranker', query: 'query', documents: ['one'] }).request,
    }, fetcher);
    await runCustomPipeline('decision', {
      'inbound.http.headers': inbound,
      upstream: snapshot,
      model: decisionModel,
      payload: parseDecisionRequest('typesafe-systemone', {
        model: 'decider',
        state: 'evidence',
        questions: { ok: { type: 'noul', instructions: 'ok?' } },
      }).request,
    }, fetcher);

    expect(observed).toEqual({
      '/v1/alpha/search': ['client-a', 'appended'],
      '/v1/audio/transcriptions': ['client-a', 'appended'],
      '/v1/chat/completions': ['client-a', 'appended'],
      '/v1/completions': ['client-a', 'appended'],
      '/v1/embeddings': ['client-a', 'appended'],
      '/v1/images/edits': ['client-a', 'appended'],
      '/v1/images/generations': ['client-a', 'appended'],
      '/v1/messages': ['client-a', 'appended'],
      '/v1/messages/count_tokens': ['client-a', 'appended'],
      '/v1/responses': ['client-a', 'appended'],
      '/v1/responses/compact': ['client-a', 'appended'],
      '/v1beta/models/chat:streamGenerateContent': ['client-a', 'appended'],
      '/v1beta/models/chat:countTokens': ['client-a', 'appended'],
      '/v2/rerank': ['client-a', 'appended'],
      '/v1/systemone': ['client-a', 'appended'],
    });
  });
});
