import { test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { customFetchModels } from '../src/fetch.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import { customIngressHeaderRulesStage } from '../src/pipelines/common/stages/ingress-header-rules.ts';
import { buildCustomRequestHeaders } from '../src/pipelines/index.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, secret } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  assertThrows,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  PIPELINE_CANARY_KEY,
  sseResponse,
  stubUpstreamModel,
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
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const baseRecord: UpstreamRecord = {
  id: 'up_test',
  kind: 'custom',
  name: 'Test Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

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

const runCustomOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  payload: UpstreamPayload<Op>,
  inboundHeaders: HttpHeaders = [],
) => {
  const pipeline = customUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': inboundHeaders,
    upstream: toUpstreamSnapshot(record),
    model: stubUpstreamModel({ id: 'test-model', upstreamModelId: 'test-model' }),
    payload,
  }, {
    services: stubUpstreamServices({ fetcher: async () => directFetcher }),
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

test('admin pathOverrides replace defaults and propagate to derived sub-paths', async () => {
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      ...(baseRecord.config as Record<string, unknown>),
      pathOverrides: {
        '/messages': '/api/v1/messages',
        '/responses': '/api/v1/responses',
        '/alpha/search': '/api/search',
      },
    },
  };
  const seen: string[] = [];
  await withMockedFetch(
    request => {
      seen.push(request.url);
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/v1/messages' || pathname === '/v1/chat/completions') {
        return sseResponse();
      }
      if (pathname === '/api/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (pathname === '/api/v1/responses/compact') return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      return jsonResponse({ results: [] });
    },
    async () => {
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      // count_tokens / compact follow their parent override.
      await runCustomOp('anthropicMessagesCountTokens', record, {
        body: { model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCustomOp('openaiResponsesCompact', record, {
        model: 'test-model',
        input: [],
      });
      await runCustomOp('alphaSearch', record, { query: 'floway' });
      // Endpoints without an override fall back to the OpenAI default.
      await runCustomOp('openaiChatCompletions', record, {
        model: 'test-model',
        messages: [{ role: 'user', content: 'hi' }],
      });
    },
  );

  assertEquals(seen, [
    'https://custom.example.com/api/v1/messages',
    'https://custom.example.com/api/v1/messages/count_tokens',
    'https://custom.example.com/api/v1/responses/compact',
    'https://custom.example.com/api/search',
    'https://custom.example.com/v1/chat/completions',
  ]);
});

test('customFetchModels uses modelsFetch.authStyle independently from the inference protocol', async () => {
  const { config: stored } = assertCustomUpstreamRecord(baseRecord);
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      ...stored,
      endpoints: { anthropicMessages: {} },
      modelsFetch: { enabled: true, authStyle: 'bearer' },
    },
  };
  const { config } = assertCustomUpstreamRecord(record);
  const observed: { hostname: string; authorization: string | null; xApiKey: string | null }[] = [];
  await withMockedFetch(
    request => {
      observed.push({
        hostname: new URL(request.url).hostname,
        authorization: request.headers.get('authorization'),
        xApiKey: request.headers.get('x-api-key'),
      });
      return new URL(request.url).pathname === '/v1/messages' ? sseResponse() : jsonResponse({ data: [] });
    },
    async () => {
      await customFetchModels(config, directFetcher);
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(observed, [
    { hostname: 'custom.example.com', authorization: 'Bearer sk-test', xApiKey: null },
    { hostname: 'custom.example.com', authorization: null, xApiKey: 'sk-test' },
  ]);
});

test('an empty apiKey sends neither Authorization nor x-api-key nor anthropic-version', async () => {
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      baseUrl: 'https://internal.example.com',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
    },
  };
  let authHeader: string | null = null;
  let xApiKey: string | null = null;
  let anthropicVersion: string | null = null;
  await withMockedFetch(
    request => {
      authHeader = request.headers.get('authorization');
      xApiKey = request.headers.get('x-api-key');
      anthropicVersion = request.headers.get('anthropic-version');
      return sseResponse();
    },
    async () => {
      await runCustomOp('openaiChatCompletions', record, {
        model: 'test-model',
        messages: [{ role: 'user', content: 'hi' }],
      });
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(authHeader, null);
  assertEquals(xApiKey, null);
  assertEquals(anthropicVersion, null);
});

test('buildCustomRequestHeaders marks auth headers Secret and keeps operator custom headers plain', () => {
  const { config } = assertCustomUpstreamRecord(baseRecord);
  const bearerHeaders = buildCustomRequestHeaders(config, 'bearer', [['x-operator', 'plain-val']], 'application/json');
  const authEntry = bearerHeaders.find(([name]) => name.toLowerCase() === 'authorization');
  const operatorEntry = bearerHeaders.find(([name]) => name.toLowerCase() === 'x-operator');
  assertExists(authEntry);
  assertExists(operatorEntry);
  assertEquals(typeof authEntry[1], 'object');
  assertEquals(String(authEntry[1]), '[secret]');
  assertThrows(() => getHeader(bearerHeaders, 'authorization'), TypeError);
  assertEquals(typeof operatorEntry[1], 'string');
  assertEquals(getHeader(bearerHeaders, 'x-operator'), 'plain-val');

  const anthropicHeaders = buildCustomRequestHeaders(
    config,
    'x-api-key',
    [['anthropic-version', '2024-01-01']],
    'application/json',
  );
  const xApiKeyEntry = anthropicHeaders.find(([name]) => name.toLowerCase() === 'x-api-key');
  assertExists(xApiKeyEntry);
  assertEquals(typeof xApiKeyEntry[1], 'object');
  assertEquals(String(xApiKeyEntry[1]), '[secret]');
  assertThrows(() => getHeader(anthropicHeaders, 'x-api-key'), TypeError);
  assertEquals(getHeader(anthropicHeaders, 'anthropic-version'), '2024-01-01');
});

test('customIngressHeaderRulesStage filters dynamically, preserves multiplicity, and preserves response canary', async () => {
  const space = withCanarySpace(upstreamBaseFacts);
  let forwardedHeaders: HttpHeaders = [];
  const terminal = space.defineStage({
    name: 'capture',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        'http.headers': required<HttpHeaders>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        [PIPELINE_CANARY_KEY]: optional<unknown>(),
      },
    },
    execute: async facts => {
      forwardedHeaders = facts['http.headers'];
      return withCanaryResponse({ http: null }, 'custom-canary');
    },
  });
  const entry = asEntry(space.compose('test:custom-ingress', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      'http.headers': required<HttpHeaders>(),
    },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [customIngressHeaderRulesStage],
    ending: terminal,
  }));

  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      ...(baseRecord.config as Record<string, unknown>),
      ingressHeadersRules: [
        { key: 'x-trace', value: null },
        { key: 'x-trace', value: 'added' },
        { key: 'x-static', value: 'fixed' },
      ],
    },
  };
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    upstream: toUpstreamSnapshot(record),
    'http.headers': [
      ['X-Trace', 'a'],
      ['x-trace', 'b'],
      ['x-unlisted', 'dropped'],
      ['x-secret', secret('hidden')],
    ],
  }, { services: stubUpstreamServices() });
  const result = await call;
  host.abort(call).discard();
  host.close();
  await settle();

  assertEquals(result[PIPELINE_CANARY_KEY], 'custom-canary');
  assertEquals(forwardedHeaders, [
    ['x-trace', 'a'],
    ['x-trace', 'b'],
    ['x-trace', 'added'],
    ['x-static', 'fixed'],
  ]);
});
