import { test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { customFetchModels } from '../src/fetch.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import { asEntry } from '@floway-dev/pipeline';
import { assertEquals, createTestHostScope, jsonResponse, sseResponse, stubUpstreamModel, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, toUpstreamSnapshot, type UpstreamOperation, type UpstreamPayload, type UpstreamRecord } from '@floway-dev/upstream';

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

const runCustomOp = async <Op extends UpstreamOperation>(
  op: Op,
  record: UpstreamRecord,
  payload: UpstreamPayload<Op>,
): Promise<void> => {
  const pipeline = customUpstreamPlugin.pipelines[op];
  if (pipeline === undefined) throw new Error(`Missing pipeline for ${op}`);
  const entry = asEntry(pipeline);
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    {
      'http.headers': [],
      upstream: toUpstreamSnapshot(record),
      model: stubUpstreamModel({ upstreamModelId: 'model-1', upstreamData: 'model-1' }),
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
      const { pathname } = new URL(request.url);
      if (pathname === '/api/v1/messages' || pathname === '/v1/chat/completions') {
        return sseResponse();
      }
      if (pathname === '/api/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (pathname === '/api/v1/responses/compact') return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      return jsonResponse({});
    },
    async () => {
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCustomOp('anthropicMessagesCountTokens', record, {
        body: { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCustomOp('openaiResponsesCompact', record, { model: 'm', input: [] });
      await runCustomOp('alphaSearch', record, { query: 'hi' });
      await runCustomOp('openaiChatCompletions', record, { model: 'm', messages: [{ role: 'user', content: 'hi' }] });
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
      return new URL(request.url).pathname === '/v1/messages' ? sseResponse() : jsonResponse({});
    },
    async () => {
      await customFetchModels(config, directFetcher);
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(observed, [
    { hostname: 'custom.example.com', authorization: 'Bearer sk-test', xApiKey: null },
    { hostname: 'custom.example.com', authorization: null, xApiKey: 'sk-test' },
  ]);
});

test('an empty apiKey sends neither Authorization, x-api-key, nor default anthropic-version', async () => {
  const record: UpstreamRecord = {
    ...baseRecord,
    config: {
      baseUrl: 'https://internal.example.com',
      apiKey: '',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
    },
  };
  const observed: { auth: string | null; xApiKey: string | null; anthropicVersion: string | null }[] = [];
  await withMockedFetch(
    request => {
      observed.push({
        auth: request.headers.get('authorization'),
        xApiKey: request.headers.get('x-api-key'),
        anthropicVersion: request.headers.get('anthropic-version'),
      });
      return sseResponse();
    },
    async () => {
      await runCustomOp('openaiChatCompletions', record, { model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      await runCustomOp('anthropicMessages', record, {
        body: { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(observed, [
    { auth: null, xApiKey: null, anthropicVersion: null },
    { auth: null, xApiKey: null, anthropicVersion: null },
  ]);
});
