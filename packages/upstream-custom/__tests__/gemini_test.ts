import { test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { asEntry } from '@floway-dev/pipeline';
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
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const defaultGeminiModels: UpstreamModelConfig[] = [
  { upstreamModelId: 'gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
];

const buildUpstream = (baseUrl = 'https://generativelanguage.googleapis.com'): UpstreamRecord => ({
  id: 'up_gemini',
  kind: 'custom',
  name: 'Gemini',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-17T00:00:00.000Z',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl,
    apiKey: 'AIza-test',
    endpoints: { geminiGenerateContent: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
});

const getModels = (record: UpstreamRecord, manualModels?: readonly UpstreamModelConfig[]) =>
  customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    ...(manualModels === undefined ? {} : { manualModels }),
  });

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
) => {
  const pipeline = customUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record),
    model,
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

test('Gemini generation posts to the model action path with alt=sse and the x-goog-api-key header', async () => {
  const record = buildUpstream();
  let request: Request | undefined;

  await withMockedFetch(
    observed => {
      request = observed;
      return sseResponse();
    },
    async () => {
      const [model] = await getModels(record, defaultGeminiModels);
      assertExists(model);
      const result = await runOp('geminiGenerateContent', record, model, {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      });
      assertEquals(result.outcome.kind, 'stream');
      assertEquals(result.usageModelKey, undefined);
    },
  );

  assertExists(request);
  assertEquals(request.method, 'POST');
  assertEquals(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
  // The model and the action travel in the path; the body must not repeat them.
  assertEquals(await request.json(), { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] });
  assertEquals(request.headers.get('x-goog-api-key'), 'AIza-test');
  assertEquals(request.headers.get('authorization'), null);
});

test('baseUrl places the generation root, and a stored models/ prefix is stripped with usageModelKey emitted on success only', async () => {
  // The root itself is fixed; a deployment that serves the API under a prefix
  // states it once in baseUrl, which the catalog fetch shares.
  const record = buildUpstream('https://gemini-proxy.example.com/api/gemini');
  let request: Request | undefined;

  await withMockedFetch(
    observed => {
      request = observed;
      return sseResponse();
    },
    async () => {
      const [model] = await getModels(record, [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ]);
      assertExists(model);
      const result = await runOp('geminiGenerateContent', record, model, { contents: [] });
      assertEquals(result.outcome.kind, 'stream');
      assertEquals(result.usageModelKey, 'gemini-3-flash');
    },
  );

  assertExists(request);
  assertEquals(request.url, 'https://gemini-proxy.example.com/api/gemini/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');

  // On upstream error, usageModelKey must be omitted.
  await withMockedFetch(
    () => jsonResponse({ error: { message: 'bad' } }, 400),
    async () => {
      const [model] = await getModels(record, [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ]);
      assertExists(model);
      const result = await runOp('geminiGenerateContent', record, model, { contents: [] });
      assertEquals(result.outcome.kind, 'error');
      assertEquals(result.usageModelKey, undefined);
    },
  );
});

test('countTokens posts the generate payload inside the generateContentRequest envelope', async () => {
  const record = buildUpstream();
  let request: Request | undefined;

  await withMockedFetch(
    observed => {
      request = observed;
      return jsonResponse({ totalTokens: 12 });
    },
    async () => {
      const [model] = await getModels(record, defaultGeminiModels);
      assertExists(model);
      const result = await runOp('geminiGenerateContentCountTokens', record, model, {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        systemInstruction: { parts: [{ text: 'be brief' }] },
      });
      assertEquals(result.http?.status, 200);
      assertEquals(result.outcome, { kind: 'result', value: { totalTokens: 12 } });
      assertEquals(result.usageModelKey, undefined);
    },
  );

  assertExists(request);
  assertEquals(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:countTokens');
  // The countTokens body has no top-level slot for generate fields; Google
  // rejects `systemInstruction` there as an unknown name.
  assertEquals(await request.json(), {
    generateContentRequest: {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: { parts: [{ text: 'be brief' }] },
      model: 'models/gemini-3-flash',
    },
  });
});

test('the catalog parser reads Gemini models and keeps only generateContent-capable entries', async () => {
  const record = buildUpstream();
  const fetchingRecord: UpstreamRecord = {
    ...record,
    config: { ...(record.config as Record<string, unknown>), modelsFetch: { enabled: true, authStyle: 'x-goog-api-key' } },
  };

  await withMockedFetch(
    () => new Response(JSON.stringify({
      models: [
        {
          name: 'models/gemini-3-flash',
          displayName: 'Gemini 3 Flash',
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
        },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
    async () => {
      const models = await getModels(fetchingRecord, []);
      assertEquals(models.map(model => model.id), ['gemini-3-flash']);
      assertEquals(models[0]?.display_name, 'Gemini 3 Flash');
      assertEquals(models[0]?.limits, { max_prompt_tokens: 1048576, max_context_window_tokens: 1048576, max_output_tokens: 65536 });
      assertEquals(models[0]?.endpoints, { geminiGenerateContent: {} });
    },
  );
});

test('the catalog fetch follows nextPageToken until the Gemini listing is complete', async () => {
  const record = buildUpstream();
  const fetchingRecord: UpstreamRecord = {
    ...record,
    config: { ...(record.config as Record<string, unknown>), modelsFetch: { enabled: true, authStyle: 'x-goog-api-key', endpoint: '/v1beta/models' } },
  };
  const urls: string[] = [];

  await withMockedFetch(
    observed => {
      urls.push(observed.url);
      return new URL(observed.url).searchParams.get('pageToken') === null
        ? jsonResponse({ models: [{ name: 'models/gemini-3-flash' }], nextPageToken: 'page-2' })
        : jsonResponse({ models: [{ name: 'models/gemini-3-pro' }] });
    },
    async () => {
      const models = await getModels(fetchingRecord, []);
      assertEquals(models.map(model => model.id), ['gemini-3-flash', 'gemini-3-pro']);
    },
  );

  assertEquals(urls, [
    'https://generativelanguage.googleapis.com/v1beta/models',
    'https://generativelanguage.googleapis.com/v1beta/models?pageToken=page-2',
  ]);
});
