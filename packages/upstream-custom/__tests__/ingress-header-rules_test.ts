import { test } from 'vitest';

import type { CustomIngressHeaderRule } from '../src/config.ts';
import { assertCustomUpstreamRecord, customUpstreamPlugin } from '../src/index.ts';
import { customIngressHeaderRulesStage } from '../src/pipelines/common/stages/ingress-header-rules.ts';
import { buildCustomRequestHeaders } from '../src/pipelines/index.ts';
import { getHeader, type HttpHeaders, type HttpTransportResult } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import { parseRerankRequest } from '@floway-dev/protocols/rerank';
import {
  assertEquals,
  assertExists,
  assertThrows,
  createTestHostScope,
  jsonResponse,
  PIPELINE_CANARY_KEY,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamBaseFacts,
  type Fetcher,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamRecord,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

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
  'client sends nothing': [['x-unlisted', 'dropped']],
  'client sends two values': [['x-unlisted', 'dropped'], ['X-Route', 'client-a'], ['x-route', 'client-b']],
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

const upstreamLines = async (rules: CustomIngressHeaderRule[], inboundHeaders: HttpHeaders): Promise<[string, string][]> => {
  const record = buildCustomUpstream(rules);
  let observed: [string, string][] | undefined;
  const fetcher: Fetcher = (_url, init) => {
    observed = init.headers as [string, string][];
    return Promise.resolve(sseResponse());
  };

  const [model] = await customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: CHAT_MODEL,
  });
  assertExists(model);
  const entry = asEntry(customUpstreamPlugin.pipelines.openaiChatCompletions!);
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    {
      'http.headers': inboundHeaders,
      upstream: toUpstreamSnapshot(record),
      model,
      payload: { model: 'chat', messages: [] },
    },
    { services: stubUpstreamServices({ fetcher: async () => fetcher }) },
  );
  await call;
  host.abort(call).discard();
  host.close();
  await settle();
  assertEquals(errors, []);

  assertExists(observed);
  return observed;
};

const valuesFor = (lines: readonly (readonly [string, string])[], name: string): string[] =>
  lines.flatMap(([candidate, value]) => candidate.toLowerCase() === name ? [value] : []);

for (const [ruleName, rules] of Object.entries(RULES)) {
  for (const [clientName, inboundHeaders] of Object.entries(INBOUND)) {
    test(`${ruleName}: ${clientName}`, async () => {
      const lines = await upstreamLines(rules, inboundHeaders);

      assertEquals(valuesFor(lines, HEADER), EXPECTED[ruleName]![clientName]!);
      // Unlisted client headers are dropped by the dynamic ingress filter stage.
      assertEquals(valuesFor(lines, 'x-unlisted'), []);
    });
  }
}

test('dynamic header filter stage preserves canary keys, wraps only credentials as Secret, and preserves operator header precedence', async () => {
  const canarySpace = withCanarySpace(upstreamBaseFacts);
  let observedAfterFilter: HttpHeaders | undefined;
  const canaryToken = 'custom-header-canary';

  const probeEntry = asEntry(canarySpace.compose('test:custom-header-canary', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      'http.headers': required<HttpHeaders>(),
    },
    exit: withCanaryExit({
      'http.result': required<HttpTransportResult>(),
    }),
    stages: [customIngressHeaderRulesStage],
    ending: canarySpace.defineStage({
      name: 'inspect',
      request: {
        needs: { 'http.headers': required<HttpHeaders>() },
      },
      return: {
        provides: withCanaryExit({ 'http.result': required<HttpTransportResult>() }),
      },
      execute: async facts => {
        observedAfterFilter = facts['http.headers'];
        const httpResult: HttpTransportResult = { ok: false, error: { kind: 'transport', cause: null, message: 'probe' } };
        return withCanaryResponse({ 'http.result': httpResult }, canaryToken);
      },
    }),
  }));

  const record = buildCustomUpstream([
    { key: 'api-key', value: 'operator-plain-key' },
    { key: 'anthropic-version', value: '2025-01-01' },
    { key: 'x-pass', value: null },
  ]);

  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    probeEntry,
    {
      upstream: toUpstreamSnapshot(record),
      'http.headers': [
        ['x-pass', 'from-client'],
        ['x-unlisted', 'must-drop'],
      ],
    },
    { services: stubUpstreamServices() },
  );
  const result = await call;
  assertEquals(result[PIPELINE_CANARY_KEY], canaryToken);
  assertExists(observedAfterFilter);
  // Operator custom headers remain plain strings even when named `api-key`.
  assertEquals(getHeader(observedAfterFilter, 'api-key'), 'operator-plain-key');
  assertEquals(getHeader(observedAfterFilter, 'anthropic-version'), '2025-01-01');
  assertEquals(getHeader(observedAfterFilter, 'x-pass'), 'from-client');
  assertEquals(getHeader(observedAfterFilter, 'x-unlisted'), undefined);
  host.discard(call);
  host.close();
  await settle();
  assertEquals(errors, []);

  // Verify provider default `anthropic-version` yields to operator/inbound rule while
  // `x-api-key` credential is wrapped in Secret and unwrapped at httpTerminal.
  let observedAnthropicLines: [string, string][] | undefined;
  const anthropicEntry = asEntry(customUpstreamPlugin.pipelines.anthropicMessages!);
  const host2 = createTestHostScope();
  const call2 = host2.host.run(
    anthropicEntry,
    {
      'http.headers': [['x-pass', 'from-client'], ['x-unlisted', 'must-drop']],
      upstream: toUpstreamSnapshot(record),
      model: stubUpstreamModel({ upstreamModelId: 'claude-1' }),
      payload: {
        body: { model: 'claude-1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['beta-a'],
      },
    },
    {
      services: stubUpstreamServices({
        fetcher: async () => async (_url, init) => {
          observedAnthropicLines = init.headers as [string, string][];
          return sseResponse();
        },
      }),
    },
  );
  await call2;
  host2.host.abort(call2).discard();
  host2.host.close();
  await host2.settle();
  assertEquals(host2.errors, []);

  assertExists(observedAnthropicLines);
  assertEquals(valuesFor(observedAnthropicLines, 'anthropic-version'), ['2025-01-01']);
  assertEquals(valuesFor(observedAnthropicLines, 'x-api-key'), ['sk-test']);
  assertEquals(valuesFor(observedAnthropicLines, 'api-key'), ['operator-plain-key']);
  assertEquals(valuesFor(observedAnthropicLines, 'anthropic-beta'), ['beta-a']);
  assertEquals(valuesFor(observedAnthropicLines, 'x-unlisted'), []);

  // Auth headers carry Secret<string> (getHeader rejects reading Secrets),
  // whereas operator custom headers remain plain strings even when named `api-key`.
  const { config } = assertCustomUpstreamRecord(record);
  const bearerHeaders = buildCustomRequestHeaders(config, 'bearer', observedAfterFilter, 'application/json');
  assertThrows(() => getHeader(bearerHeaders, 'Authorization'), TypeError);
  assertEquals(getHeader(bearerHeaders, 'api-key'), 'operator-plain-key');

  const anthropicHeaders = buildCustomRequestHeaders(config, 'x-api-key', observedAfterFilter, 'application/json');
  assertThrows(() => getHeader(anthropicHeaders, 'x-api-key'), TypeError);
  assertEquals(getHeader(anthropicHeaders, 'anthropic-version'), '2025-01-01');

  const geminiHeaders = buildCustomRequestHeaders(config, 'x-goog-api-key', observedAfterFilter, 'application/json');
  assertThrows(() => getHeader(geminiHeaders, 'x-goog-api-key'), TypeError);
});

test('every endpoint resolves the same ingress header rules', async () => {
  const rules: CustomIngressHeaderRule[] = [
    { key: HEADER, value: null },
    { key: HEADER, value: 'appended' },
  ];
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
      },
    },
    { upstreamModelId: 'reranker', kind: 'rerank', endpoints: { rerank: {} }, rerankTarget: { protocol: 'cohere-v2' } },
    { upstreamModelId: 'decider', kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'typesafe-systemone' } },
  ];
  const record = buildCustomUpstream(rules);
  const observed: Record<string, string | null> = {};

  const runOp = async <Op extends UpstreamOperation>(
    op: Op,
    model: UpstreamModel,
    payload: UpstreamPayload<Op>,
  ) => {
    const entry = asEntry(customUpstreamPlugin.pipelines[op]!);
    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      {
        'http.headers': [[HEADER, 'client-a'], ['x-drop-me', 'nope']],
        upstream: toUpstreamSnapshot(record),
        model,
        payload,
      },
      { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
    );
    await call;
    host.abort(call).discard();
    host.close();
    await settle();
    assertEquals(errors, []);
  };

  await withMockedFetch(
    request => {
      const { pathname } = new URL(request.url);
      observed[pathname] = request.headers.get(HEADER);
      assertEquals(request.headers.get('x-drop-me'), null);
      if (pathname === '/v1/chat/completions' || pathname === '/v1/responses' || pathname === '/v1/messages') return sseResponse();
      if (pathname === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (pathname === '/v1/responses/compact') return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      return jsonResponse({});
    },
    async () => {
      const models = await customUpstreamPlugin.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: allEndpointModels,
      });
      const model = models.find(candidate => candidate.id === 'chat');
      const rerankModel = models.find(candidate => candidate.id === 'reranker');
      const decisionModel = models.find(candidate => candidate.id === 'decider');
      assertExists(model);
      assertExists(rerankModel);
      assertExists(decisionModel);
      const messagesPayload = {
        body: { model: 'chat', max_tokens: 10, messages: [{ role: 'user' as const, content: 'hi' }] },
        anthropicBeta: [],
      };

      await runOp('alphaSearch', model, { query: 'hi' });
      await runOp('openaiChatCompletions', model, { model: 'chat', messages: [] });
      await runOp('openaiCompletions', model, { model: 'chat', prompt: 'hi' });
      await runOp('openaiResponses', model, { model: 'chat', input: [] });
      await runOp('openaiResponsesCompact', model, { model: 'chat', input: [] });
      await runOp('anthropicMessages', model, messagesPayload);
      await runOp('anthropicMessagesCountTokens', model, messagesPayload);
      await runOp('openaiEmbeddings', model, { model: 'chat', input: 'hi' });
      await runOp('openaiImagesGenerations', model, { model: 'chat', prompt: 'hi' });
      await runOp('openaiImagesEdits', model, {
        parameters: { prompt: 'hi' },
        images: [{ type: 'upload', file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1]) } }],
      });
      await runOp('openaiAudioTranscriptions', model, {
        entries: [{ name: 'file', value: { name: 'voice.ogg', mediaType: 'audio/ogg', bytes: new Uint8Array([1]) } }],
      });
      await runOp('rerank', rerankModel, parseRerankRequest('cohere-v1', { model: 'reranker', query: 'query', documents: ['one'] }).request);
      await runOp('decision', decisionModel, {
        sourceProtocol: 'typesafe-systemone',
        raw: { model: 'decider', state: 'hello', questions: [{ type: 'noul', name: 'q1' }] },
        state: { kind: 'text', value: 'hello' },
        questions: [{ type: 'noul', name: 'q1' }],
      });
    },
  );

  assertEquals(observed, {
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
    '/v1/systemone': 'client-a, appended',
    '/v2/rerank': 'client-a, appended',
  });
});
