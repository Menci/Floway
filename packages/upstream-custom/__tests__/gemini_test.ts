import { describe, expect, test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import type { HostScope } from '@floway-dev/pipeline';
import {
  jsonResponse,
  runPipeline,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamModelConfig,
  type UpstreamOp,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const defaultGeminiModels: UpstreamModelConfig[] = [
  { upstreamModelId: 'gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
];

const buildUpstream = (
  baseUrl = 'https://generativelanguage.googleapis.com',
  pathOverrides?: Record<string, string>,
): UpstreamRecord & { readonly version: number } => ({
  id: 'up_gemini',
  kind: 'custom',
  version: 1,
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
    ...(pathOverrides === undefined ? {} : { pathOverrides }),
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
});

const runCustomPipeline = async <Op extends UpstreamOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: UpstreamPipelineResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineResponse<Op>> => {
  const result = await runPipeline(
    customUpstreamPlugin.pipelines[op]!,
    req,
    stubUpstreamServices({ http: { fetcher: () => fetcher } }),
    onResponse === undefined ? {} : { onResponse },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result.response;
};

describe('custom Gemini support', () => {
  test('Gemini generation posts to the model action path with alt=sse and the x-goog-api-key header', async () => {
    const record = buildUpstream();
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: defaultGeminiModels,
    });
    let observedUrl = '';
    let observedMethod = '';
    let observedBody: unknown;
    let observedHeaders: Headers | undefined;

    const res = await runCustomPipeline(
      'geminiGenerateContent',
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      },
      async (url, init) => {
        observedUrl = url;
        observedMethod = init.method ?? '';
        observedHeaders = new Headers(init.headers);
        observedBody = JSON.parse(await new Response(init.body).text());
        return sseResponse('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n');
      },
      async (result, host) => {
        expect(result.response.ok).toBe(true);
        if (!result.response.ok) return;
        for await (const item of host.open(result.response.value)) {
          expect(item.ok).toBe(true);
        }
      },
    );

    expect(observedMethod).toBe('POST');
    expect(observedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    // The model and the action travel in the path; the body must not repeat them.
    expect(observedBody).toEqual({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] });
    expect(observedHeaders?.get('x-goog-api-key')).toBe('AIza-test');
    expect(observedHeaders?.get('authorization')).toBeNull();
    expect(res.response.ok).toBe(true);
    expect(res.model).toBeUndefined();
  });

  test('baseUrl and trailing-slash /v1beta/models override avoid // and return updated model when models/ is stripped', async () => {
    const record = buildUpstream('https://gemini-proxy.example.com/api/gemini', {
      '/v1beta/models': '/v1beta/models/',
    });
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ],
    });
    let observedUrl = '';

    const res = await runCustomPipeline(
      'geminiGenerateContent',
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { contents: [] },
      },
      async url => {
        observedUrl = url;
        return sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
      },
      async (result, host) => {
        if (result.response.ok) {
          for await (const _item of host.open(result.response.value)) { /* drain */ }
        }
      },
    );

    expect(observedUrl).toBe('https://gemini-proxy.example.com/api/gemini/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    expect(res.response.ok).toBe(true);
    expect(res.model).toEqual({ ...model!, upstreamModelId: 'gemini-3-flash' });
  });

  test('countTokens strips trailing slashes on /v1beta/models override, wraps generateContentRequest, and returns updated model when models/ is stripped', async () => {
    const record = buildUpstream('https://generativelanguage.googleapis.com', {
      '/v1beta/models': '/v1beta/models/',
    });
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ],
    });
    let observedUrl = '';
    let observedBody: unknown;

    const res = await runCustomPipeline(
      'geminiGenerateContentCountTokens',
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }], systemInstruction: { parts: [{ text: 'be brief' }] } },
      },
      async (url, init) => {
        observedUrl = url;
        observedBody = JSON.parse(await new Response(init.body).text());
        return jsonResponse({ totalTokens: 12 });
      },
    );

    expect(res['outbound.http.head'].ok && res['outbound.http.head'].value.status).toBe(200);
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value).toEqual({ totalTokens: 12 });
    }
    expect(res.model).toEqual({ ...model!, upstreamModelId: 'gemini-3-flash' });
    expect(observedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:countTokens');
    expect(observedBody).toEqual({
      generateContentRequest: {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        systemInstruction: { parts: [{ text: 'be brief' }] },
        model: 'models/gemini-3-flash',
      },
    });
  });

  test('the catalog parser reads Gemini models and keeps only generateContent-capable entries', async () => {
    const record = buildUpstream();
    const fetchRecord: UpstreamRecord = {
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
        const models = await customUpstreamPlugin.getModels(fetchRecord, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
        });
        expect(models.map(model => model.id)).toEqual(['gemini-3-flash']);
        expect(models[0]!.display_name).toBe('Gemini 3 Flash');
        expect(models[0]!.limits).toEqual({ max_prompt_tokens: 1048576, max_context_window_tokens: 1048576, max_output_tokens: 65536 });
        expect(models[0]!.endpoints).toEqual({ geminiGenerateContent: {} });
      },
    );
  });

  test('the catalog fetch follows nextPageToken until the Gemini listing is complete', async () => {
    const record = buildUpstream();
    const fetchRecord: UpstreamRecord = {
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
        const models = await customUpstreamPlugin.getModels(fetchRecord, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
        });
        expect(models.map(model => model.id)).toEqual(['gemini-3-flash', 'gemini-3-pro']);
      },
    );

    expect(urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models',
      'https://generativelanguage.googleapis.com/v1beta/models?pageToken=page-2',
    ]);
  });
});
