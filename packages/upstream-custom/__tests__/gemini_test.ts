import { test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { asEntry } from '@floway-dev/pipeline';
import { isRawNumber, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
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
  type UpstreamModel,
  type UpstreamModelConfig,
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

const runGemini = async (
  record: UpstreamRecord,
  model: UpstreamModel,
  payload: GeminiGenerateContentPayload,
) => {
  const entry = asEntry(customUpstreamPlugin.pipelines.geminiGenerateContent!);
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    { 'http.headers': [], upstream: toUpstreamSnapshot(record), model, payload },
    { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
  );
  const result = await call;
  const stream = result.outcome.kind === 'stream' ? await collectManagedStream(host, result.outcome.stream) : null;
  host.discard(call);
  host.close();
  await settle();
  assertEquals(errors, []);
  return { result, stream };
};

test('Gemini generation posts to the model action path with alt=sse and the x-goog-api-key header', async () => {
  const record = buildUpstream();
  let request: Request | undefined;
  let rawBodyText = '';

  await withMockedFetch(
    async observed => {
      request = observed;
      rawBodyText = await observed.text();
      return sseResponse('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n');
    },
    async () => {
      const [model] = await customUpstreamPlugin.getModels(record, {
        fetcher: directFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: defaultGeminiModels,
      });
      assertExists(model);
      const payload = parseJSONWithRawNumbers(
        '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{"temperature":1.0}}',
      ) as GeminiGenerateContentPayload;
      const { result, stream } = await runGemini(record, model, payload);
      assertEquals(result.outcome.kind, 'stream');
      assertEquals(Object.hasOwn(result, 'usageModelKey'), false);
      assertEquals(stream?.ok, true);
    },
  );

  assertExists(request);
  assertEquals(request.method, 'POST');
  assertEquals(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
  // The model and the action travel in the path; the body preserves JSON.rawJSON verbatim.
  assertEquals(rawBodyText, '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{"temperature":1.0}}');
  assertEquals(request.headers.get('x-goog-api-key'), 'AIza-test');
  assertEquals(request.headers.get('authorization'), null);
});

test('baseUrl places the generation root, and a stored models/ prefix is stripped with usageModelKey emitted only on success', async () => {
  const record = buildUpstream('https://gemini-proxy.example.com/api/gemini');
  let request: Request | undefined;

  const [model] = await customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: [{ upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } }],
  });
  assertExists(model);

  await withMockedFetch(
    observed => {
      request = observed;
      return sseResponse();
    },
    async () => {
      const { result } = await runGemini(record, model, { contents: [] });
      assertEquals(result.outcome.kind, 'stream');
      assertEquals(result.usageModelKey, 'gemini-3-flash');
    },
  );

  assertExists(request);
  assertEquals(request.url, 'https://gemini-proxy.example.com/api/gemini/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');

  // On upstream error, usageModelKey must be omitted.
  await withMockedFetch(
    () => jsonResponse({ error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } }, 400),
    async () => {
      const { result } = await runGemini(record, model, { contents: [] });
      assertEquals(result.outcome.kind, 'error');
      assertEquals(Object.hasOwn(result, 'usageModelKey'), false);
    },
  );
});

test('countTokens posts the generate payload inside the generateContentRequest envelope and maps invalid JSON to 502 error', async () => {
  const record = buildUpstream();
  let request: Request | undefined;
  const entry = asEntry(customUpstreamPlugin.pipelines.geminiGenerateContentCountTokens!);
  const [model] = await customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: [{ upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } }],
  });
  assertExists(model);

  await withMockedFetch(
    observed => {
      request = observed;
      return jsonResponse({ totalTokens: 12 });
    },
    async () => {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        {
          'http.headers': [],
          upstream: toUpstreamSnapshot(record),
          model,
          payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }], systemInstruction: { parts: [{ text: 'be brief' }] } },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      const result = await call;
      assertEquals(result.http?.status, 200);
      assertEquals(result.outcome, { kind: 'result', value: { totalTokens: 12 } });
      assertEquals(Object.hasOwn(result, 'usageModelKey'), false);
      host.discard(call);
      host.close();
      await settle();
      assertEquals(errors, []);
    },
  );

  assertExists(request);
  assertEquals(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:countTokens');
  assertEquals(await request.json(), {
    generateContentRequest: {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: { parts: [{ text: 'be brief' }] },
      model: 'models/gemini-3-flash',
    },
  });

  // Invalid JSON body becomes an ordinary 502 upstream error outcome, not a thrown panic.
  await withMockedFetch(
    () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    async () => {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        {
          'http.headers': [],
          upstream: toUpstreamSnapshot(record),
          model,
          payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      const result = await call;
      assertEquals(result.http?.status, 200);
      assertEquals(result.outcome.kind, 'error');
      if (result.outcome.kind !== 'error') throw new Error('expected error outcome');
      assertEquals(result.outcome.error.source, 'upstream');
      assertEquals(result.outcome.error.status, 502);
      host.discard(call);
      host.close();
      await settle();
      assertEquals(errors, []);
    },
  );
});

test('the catalog parser reads Gemini models and keeps only generateContent-capable entries', async () => {
  const record = buildUpstream();
  const withFetch: UpstreamRecord = {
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
      const models = await customUpstreamPlugin.getModels(withFetch, { fetcher: directFetcher, repo: stubUpstreamRuntimeRepo() });
      assertEquals(models.map(model => model.id), ['gemini-3-flash']);
      assertEquals(models[0]?.display_name, 'Gemini 3 Flash');
      assertEquals(models[0]?.limits, { max_prompt_tokens: 1048576, max_context_window_tokens: 1048576, max_output_tokens: 65536 });
      assertEquals(models[0]?.endpoints, { geminiGenerateContent: {} });
    },
  );
});

test('the catalog fetch follows nextPageToken until the Gemini listing is complete', async () => {
  const record = buildUpstream();
  const withFetch: UpstreamRecord = {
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
      const models = await customUpstreamPlugin.getModels(withFetch, { fetcher: directFetcher, repo: stubUpstreamRuntimeRepo() });
      assertEquals(models.map(model => model.id), ['gemini-3-flash', 'gemini-3-pro']);
    },
  );

  assertEquals(urls, [
    'https://generativelanguage.googleapis.com/v1beta/models',
    'https://generativelanguage.googleapis.com/v1beta/models?pageToken=page-2',
  ]);
});

test('openaiEmbeddings preserves JSON.rawJSON numbers in response payloads', async () => {
  const record = buildUpstream('https://custom.example.com');
  const entry = asEntry(customUpstreamPlugin.pipelines.openaiEmbeddings!);
  const [model] = await customUpstreamPlugin.getModels(record, {
    fetcher: directFetcher,
    repo: stubUpstreamRuntimeRepo(),
    manualModels: [{ upstreamModelId: 'embed-1', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }],
  });
  assertExists(model);

  await withMockedFetch(
    () => new Response('{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.12345678901234567890]}]}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    async () => {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        {
          'http.headers': [],
          upstream: toUpstreamSnapshot(record),
          model,
          payload: { model: 'embed-1', input: 'hello' },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      const result = await call;
      assertEquals(result.outcome.kind, 'result');
      if (result.outcome.kind !== 'result') throw new Error('expected result');
      const data = result.outcome.value.data as { embedding: unknown[] }[];
      assertEquals(isRawNumber(data[0]?.embedding[0]), true);
      assertEquals(JSON.stringify(result.outcome.value), '{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.12345678901234567890]}]}');
      host.discard(call);
      host.close();
      await settle();
      assertEquals(errors, []);
    },
  );
});
