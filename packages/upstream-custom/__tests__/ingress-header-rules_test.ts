import { test } from 'vitest';

import type { CustomIngressHeaderRule } from '../src/config.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import { parseRerankRequest } from '@floway-dev/protocols/rerank';
import {
  assertEquals,
  assertExists,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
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

const mountUpstreamEntry = <Op extends UpstreamOperation>(op: Op, pipeline: UpstreamPipeline<Op>) => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test-mount:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: { upstream: { response: { needs: upstreamExitSlots<Op>() } } },
    execute: async (facts, scope) => await scope.into.upstream(facts),
  });
  return asEntry(space.compose(`test-entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { upstream: pipeline },
  }));
};

const runOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
  headers: HttpHeaders,
  fetcher: Fetcher = directFetcher,
) => {
  const pipeline = customUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': headers,
    upstream: toUpstreamSnapshot(record),
    model,
    payload,
  }, {
    services: stubUpstreamServices({ fetcher: async () => fetcher }),
  });
  const result = await call;
  if (result.outcome.kind === 'stream') {
    await collectManagedStream(host, result.outcome.stream);
  }
  host.abort(call).discard();
  host.close();
  await settle();
  return result;
};

// What the operator configures for one header name. `null` is the passthrough
// preset, `''` the empty preset, anything else a typed value.
const RULES: Record<string, CustomIngressHeaderRule[]> = {
  passthrough: [{ key: HEADER, value: null }],
  'passthrough after a value': [{ key: HEADER, value: 'one' }, { key: HEADER, value: null }],
  'empty beside a value': [{ key: HEADER, value: '' }, { key: HEADER, value: 'one' }],
};

const INBOUND: Record<string, HttpHeaders> = {
  'client sends nothing': [['x-unlisted', 'dropped']],
  'client sends two values': [['x-unlisted', 'dropped'], [HEADER, 'client-a'], [HEADER, 'client-b']],
};

// The upstream's `x-route` field lines for each pair, stated from the rule
// contract rather than read back from the resolver.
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

// The provider hands the transport field lines, so the lines themselves are
// what these cases read — a `Request`'s `Headers` would merge a repeated name
// back into one value and hide exactly what is under test.
const upstreamLines = async (rules: CustomIngressHeaderRule[], inbound: HttpHeaders): Promise<[string, string][]> => {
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
  await runOp('openaiChatCompletions', record, model, { model: 'chat', messages: [] }, inbound, fetcher);

  assertExists(observed);
  return observed;
};

const valuesFor = (lines: readonly (readonly [string, string])[], name: string): string[] =>
  lines.flatMap(([candidate, value]) => candidate.toLowerCase() === name ? [value] : []);

for (const [ruleName, rules] of Object.entries(RULES)) {
  for (const [clientName, inbound] of Object.entries(INBOUND)) {
    test(`${ruleName}: ${clientName}`, async () => {
      const lines = await upstreamLines(rules, inbound);

      assertEquals(valuesFor(lines, HEADER), EXPECTED[ruleName]![clientName]);
      assertEquals(valuesFor(lines, 'x-unlisted'), []);
    });
  }
}

test('configured-only headers ignore client values while passthrough replays client values in rule order', async () => {
  const lines = await upstreamLines(
    [
      { key: HEADER, value: null },
      { key: HEADER, value: 'one' },
      { key: 'x-configured', value: 'two' },
      { key: 'x-configured', value: 'three' },
    ],
    [
      [HEADER, 'client-x'],
      ['x-configured', 'client-ignored'],
    ],
  );

  assertEquals(valuesFor(lines, HEADER), ['client-x', 'one']);
  assertEquals(valuesFor(lines, 'x-configured'), ['two', 'three']);
});

test('every endpoint resolves the same rules', async () => {
  const rules: CustomIngressHeaderRule[] = [
    { key: HEADER, value: null },
    { key: HEADER, value: 'appended' },
  ];
  const allEndpointModels: UpstreamModelConfig[] = [
    {
      upstreamModelId: 'chat', kind: 'chat', endpoints: {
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
  const record = buildCustomUpstream(rules);
  const observed: Record<string, string | null> = {};

  await withMockedFetch(
    request => {
      const { pathname } = new URL(request.url);
      observed[pathname] = request.headers.get(HEADER);
      if (
        pathname === '/v1/chat/completions'
        || pathname === '/v1/responses'
        || pathname === '/v1/messages'
        || pathname.endsWith(':streamGenerateContent')
      ) {
        return sseResponse();
      }
      if (pathname === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (pathname.endsWith(':countTokens')) return jsonResponse({ totalTokens: 1 });
      if (pathname === '/v1/responses/compact') return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      if (pathname === '/v1/completions') return jsonResponse({ id: 'cmpl_1', object: 'text_completion', created: 1, model: 'chat', choices: [] });
      return jsonResponse({});
    },
    async () => {
      const models = await customUpstreamPlugin.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: allEndpointModels,
      });
      const model = models.find(candidate => candidate.upstreamModelId === 'chat');
      const rerankModel = models.find(candidate => candidate.kind === 'rerank');
      const decisionModel = models.find(candidate => candidate.kind === 'decision');
      assertExists(model);
      assertExists(rerankModel);
      assertExists(decisionModel);
      const inbound: HttpHeaders = [[HEADER, 'client-a'], ['x-unlisted', 'dropped']];
      const messagesPayload = {
        body: { model: 'chat', max_tokens: 10, messages: [{ role: 'user' as const, content: 'hi' }] },
        anthropicBeta: [] as readonly string[],
      };

      await runOp('alphaSearch', record, model, { query: 'hi' }, inbound);
      await runOp('openaiChatCompletions', record, model, { model: 'chat', messages: [] }, inbound);
      await runOp('openaiCompletions', record, model, { model: 'chat', prompt: 'hi' }, inbound);
      await runOp('openaiResponses', record, model, { model: 'chat', input: [] }, inbound);
      await runOp('openaiResponsesCompact', record, model, { model: 'chat', input: [] }, inbound);
      await runOp('anthropicMessages', record, model, messagesPayload, inbound);
      await runOp('anthropicMessagesCountTokens', record, model, messagesPayload, inbound);
      await runOp('geminiGenerateContent', record, model, { contents: [] }, inbound);
      await runOp('geminiGenerateContentCountTokens', record, model, { contents: [] }, inbound);
      await runOp('openaiEmbeddings', record, model, { model: 'chat', input: 'hi' }, inbound);
      await runOp('openaiImagesGenerations', record, model, { model: 'chat', prompt: 'hi' }, inbound);
      await runOp('openaiImagesEdits', record, model, {
        parameters: { prompt: 'hi' },
        images: [{ type: 'upload', file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1]) } }],
      }, inbound);
      await runOp('openaiAudioTranscriptions', record, model, {
        entries: [{ name: 'file', value: { name: 'voice.ogg', mediaType: 'audio/ogg', bytes: new Uint8Array([1]) } }],
      }, inbound);
      await runOp(
        'rerank',
        record,
        rerankModel,
        parseRerankRequest('cohere-v1', { model: 'reranker', query: 'query', documents: ['one'] }).request,
        inbound,
      );
      await runOp(
        'decision',
        record,
        decisionModel,
        parseDecisionRequest('typesafe-systemone', {
          model: 'decider',
          state: 'test',
          questions: { ok: { type: 'noul', instructions: 'is ok?' } },
        }).request,
        inbound,
      );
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
    '/v1beta/models/chat:countTokens': 'client-a, appended',
    '/v1beta/models/chat:streamGenerateContent': 'client-a, appended',
    '/v2/rerank': 'client-a, appended',
  });
});
