import { describe, expect, test } from 'vitest';

import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher, isReplayableBody, readReplayableBody, type Fetcher, type FetchInit } from '@floway-dev/http';
import type { HostScope } from '@floway-dev/pipeline';
import { jsonResponse, runPipeline, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamModelConfig,
  type ProtocolOp,
  type OperationResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamServices, type UpstreamPipelineRequest } from '@floway-dev/upstream/testing';

const readBodyJson = async (body: FetchInit['body']): Promise<unknown> =>
  JSON.parse(await new Response(isReplayableBody(body) ? await readReplayableBody(body) : (body ?? null)).text());

const defaultGeminiModels: UpstreamModelConfig[] = [
  { upstreamModelId: 'gemini-3-flash', kind: 'generation', endpoints: { geminiGenerateContent: {} } },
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
  optionOverrides: {},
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

describe('custom Gemini support', () => {
  test('Gemini generation posts to the model action path with alt=sse and the x-goog-api-key header', async () => {
    const record = buildUpstream();
    const [model] = await customUpstreamRegistration.getModels(record, {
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
        observedBody = await readBodyJson(init.body);
        return sseResponse('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n');
      },
      async (result, host) => {
        expect(result.response.ok).toBe(true);
        if (!result.response.ok) return;
        for await (const item of host.open(result.response.value.body)) {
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
  });

  test('baseUrl and trailing-slash /v1beta/models override avoid // when models/ is stripped', async () => {
    const record = buildUpstream('https://gemini-proxy.example.com/api/gemini', {
      '/v1beta/models': '/v1beta/models/',
    });
    const [model] = await customUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'generation', endpoints: { geminiGenerateContent: {} } },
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
          for await (const _item of host.open(result.response.value.body)) { /* drain */ }
        }
      },
    );

    expect(observedUrl).toBe('https://gemini-proxy.example.com/api/gemini/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    expect(res.response.ok).toBe(true);
  });

  test('countTokens strips trailing slashes on /v1beta/models override and wraps generateContentRequest when models/ is stripped', async () => {
    const record = buildUpstream('https://generativelanguage.googleapis.com', {
      '/v1beta/models': '/v1beta/models/',
    });
    const [model] = await customUpstreamRegistration.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'generation', endpoints: { geminiGenerateContent: {} } },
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
        observedBody = await readBodyJson(init.body);
        return jsonResponse({ totalTokens: 12 });
      },
    );

    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head.status).toBe(200);
      expect(res.response.value.body).toEqual({ totalTokens: 12 });
    }
    expect(observedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:countTokens');
    expect(observedBody).toEqual({
      generateContentRequest: {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        systemInstruction: { parts: [{ text: 'be brief' }] },
        model: 'models/gemini-3-flash',
      },
    });
  });

  test('the catalog parser reads Gemini models from /v1beta/models by default and keeps only generateContent-capable entries', async () => {
    const record = buildUpstream();
    const fetchRecord: UpstreamRecord = {
      ...record,
      config: { ...(record.config as Record<string, unknown>), modelsFetch: { enabled: true, authStyle: 'x-goog-api-key' } },
    };
    let observedUrl: string | null = null;
    let observedKey: string | null = null;

    await withMockedFetch(
      observed => {
        observedUrl = observed.url;
        observedKey = observed.headers.get('x-goog-api-key');
        return new Response(JSON.stringify({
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
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      async () => {
        const models = await customUpstreamRegistration.getModels(fetchRecord, {
          fetcher: directFetcher,
          repo: stubUpstreamRuntimeRepo(),
        });
        expect(models.map(model => model.id)).toEqual(['gemini-3-flash']);
        expect(models[0]!.display_name).toBe('Gemini 3 Flash');
        expect(models[0]!.limits).toEqual({ max_prompt_tokens: 1048576, max_context_window_tokens: 1048576, max_output_tokens: 65536 });
        expect(models[0]!.endpoints).toEqual({ geminiGenerateContent: {} });
      },
    );

    expect(observedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(observedKey).toBe('AIza-test');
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
        const models = await customUpstreamRegistration.getModels(fetchRecord, {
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
