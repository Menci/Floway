import { describe, expect, test } from 'vitest';

import { customUpstreamPlugin } from '../src/index.ts';
import { compile, createHostScope, type HostScope } from '@floway-dev/pipeline';
import { jsonResponse, sseResponse, stubUpstreamRuntimeRepo, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamModelConfig,
  type UpstreamOp,
  type UpstreamPipelineEntryFacts,
  type UpstreamPipelineExitFacts,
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

const runCustomPipeline = async <Op extends UpstreamOp>(
  op: Op,
  facts: UpstreamPipelineEntryFacts<Op>,
  fetcher: Fetcher,
  onAnswer?: (answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineExitFacts<Op>> => {
  const compiled = compile(customUpstreamPlugin.pipelines[op]!);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  let call: Promise<UpstreamPipelineExitFacts<Op>> | null = null;
  let answer!: UpstreamPipelineExitFacts<Op>;
  let completed = false;
  try {
    call = host.run(compiled, facts, { services: stubUpstreamServices({ fetcher: () => fetcher }) });
    answer = await call;
    if (onAnswer !== undefined) await onAnswer(answer, host);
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
  return answer;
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

    const answer = await runCustomPipeline(
      'geminiGenerateContent',
      {
        'http.headers': [],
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
        expect(result.outcome.kind).toBe('stream');
        if (result.outcome.kind !== 'stream') return;
        for await (const item of host.openStream(result.outcome.stream)) {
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
    expect('usageModelKey' in answer).toBe(false);
  });

  test('baseUrl places the generation root, and a stored models/ prefix is stripped with usageModelKey reported', async () => {
    const record = buildUpstream('https://gemini-proxy.example.com/api/gemini');
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ],
    });
    let observedUrl = '';

    const answer = await runCustomPipeline(
      'geminiGenerateContent',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: model!,
        payload: { contents: [] },
      },
      async url => {
        observedUrl = url;
        return sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
      },
      async (result, host) => {
        if (result.outcome.kind === 'stream') {
          for await (const _item of host.openStream(result.outcome.stream)) { /* drain */ }
        }
      },
    );

    expect(observedUrl).toBe('https://gemini-proxy.example.com/api/gemini/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    expect(answer.usageModelKey).toBe('gemini-3-flash');
  });

  test('countTokens posts the generate payload inside the generateContentRequest envelope and omits usageModelKey', async () => {
    const record = buildUpstream();
    const [model] = await customUpstreamPlugin.getModels(record, {
      fetcher: directFetcher,
      repo: stubUpstreamRuntimeRepo(),
      manualModels: [
        { upstreamModelId: 'models/gemini-3-flash', kind: 'chat', endpoints: { geminiGenerateContent: {} } },
      ],
    });
    let observedUrl = '';
    let observedBody: unknown;

    const answer = await runCustomPipeline(
      'geminiGenerateContentCountTokens',
      {
        'http.headers': [],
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

    expect(answer.http?.status).toBe(200);
    expect(answer.outcome).toEqual({ kind: 'result', value: { totalTokens: 12 } });
    expect('usageModelKey' in answer).toBe(false);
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
