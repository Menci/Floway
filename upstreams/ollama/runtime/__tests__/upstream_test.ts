import { describe, expect, test } from 'vitest';

import { ollamaPipelines } from '../src/pipelines/index.ts';
import { ollamaUpstreamRegistration } from '../src/registration.ts';
import { CREDIT_BALANCE, USAGE_TOTALS } from './usage-fixture.ts';
import { isReplayableBody, readReplayableBody, type Fetcher, type FetchInit } from '@floway-dev/http';
import { isStream, type HostScope } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  jsonResponse,
  runPipeline,
  sseResponse,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { parseDecisionRequest } from '@floway-dev/translate/decision';
import {
  toUpstreamSnapshot,
  UpstreamContractError,
  type OperationResponse,
  type ProtocolOp,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo, stubUpstreamServices } from '@floway-dev/upstream/testing';

const readBodyInit = async (body: FetchInit['body']): Promise<BodyInit | null> =>
  isReplayableBody(body) ? await readReplayableBody(body) : (body ?? null);

const readBodyJson = async (body: FetchInit['body']): Promise<Record<string, unknown>> =>
  JSON.parse(await new Response(await readBodyInit(body)).text()) as Record<string, unknown>;

const buildRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_ollama',
  kind: 'ollama',
  name: 'Ollama',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-19T00:00:00.000Z',
  updatedAt: '2026-06-19T00:00:00.000Z',
  config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test' },
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const tagsAndShow = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  if (url.pathname === '/api/tags') {
    return jsonResponse({
      models: [
        { name: 'gpt-oss:120b', modified_at: '2025-08-05T00:00:00Z' },
        { name: 'nomic-embed-text:latest', modified_at: '2025-04-01T00:00:00Z' },
        { name: 'clef:cloud', modified_at: '2025-09-01T00:00:00Z' },
      ],
    });
  }
  if (url.pathname === '/api/show') {
    const body = await request.json() as { name?: string };
    if (body.name === 'gpt-oss:120b') {
      return jsonResponse({
        capabilities: ['completion', 'tools', 'thinking'],
        details: { family: 'gptoss' },
        model_info: { 'general.architecture': 'gptoss', 'gptoss.context_length': 131072 },
      });
    }
    if (body.name === 'nomic-embed-text:latest') {
      return jsonResponse({
        capabilities: ['embedding'],
        details: { family: 'nomic-bert' },
        model_info: { 'general.architecture': 'nomic-bert', 'nomic-bert.context_length': 8192 },
      });
    }
    if (body.name === 'clef:cloud') {
      return jsonResponse({
        capabilities: ['decision', 'vision'],
        details: { family: 'clef' },
        model_info: { 'general.architecture': 'clef', 'clef.context_length': 32768 },
      });
    }
    return new Response('not found', { status: 404 });
  }
  return new Response('unexpected', { status: 500 });
};

describe('ollamaUpstreamRegistration', () => {
  test('getModels projects generation, embedding, and decision models without attaching generation metadata to non-generation models', async () => {
    await withMockedFetch(tagsAndShow, async () => {
      const models = await ollamaUpstreamRegistration.getModels(buildRecord(), {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
      });
      const gptoss = models.find(m => m.id === 'gpt-oss:120b')!;
      expect(gptoss.kind).toBe('generation');
      expect(gptoss.options.openaiResponsesStore).toBe('force-false');
      expect(Object.keys(gptoss.endpoints).sort()).toEqual([
        'anthropicMessages',
        'openaiChatCompletions',
        'openaiCompletions',
        'openaiResponses',
      ]);
      expect(gptoss.limits.max_context_window_tokens).toBe(131072);
      expect(gptoss.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
      expect(gptoss.pricing?.entries[0]?.rates.input_tokens).toBe('0.00000015');
      expect(gptoss.pricing?.entries[0]?.rates.output_tokens).toBe('0.0000006');
      const embed = models.find(m => m.id === 'nomic-embed-text:latest')!;
      expect(embed.kind).toBe('embedding');
      expect(Object.keys(embed.endpoints)).toEqual(['openaiEmbeddings']);
      const decision = models.find(m => m.id === 'clef:cloud')!;
      expect(decision.kind).toBe('decision');
      expect(decision.generation).toBeUndefined();
      expect(decision.decisionTarget).toEqual({ protocol: 'typesafe-systemone' });
    });
  });

  test('getModels merges manual overrides in front of auto-fetched models and drops the auto duplicate', async () => {
    await withMockedFetch(tagsAndShow, async () => {
      const models = await ollamaUpstreamRegistration.getModels(buildRecord(), {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{
          upstreamModelId: 'gpt-oss:120b',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          display_name: 'Pinned 120B',
          generation: { image_detail_original: true },
          pricing: { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] },
        }],
      });
      expect(models[0]!.id).toBe('gpt-oss:120b');
      expect(models[0]!.display_name).toBe('Pinned 120B');
      expect(Object.keys(models[0]!.endpoints)).toEqual(['openaiChatCompletions']);
      expect(models[0]!.generation).toEqual({ image_detail_original: true });
      expect(models[0]!.opaqueBlobCompatibilityScope).toEqual({ bindToUpstream: true });
      expect(models[0]!.pricing).toEqual({ entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] });
      expect(models.filter(m => m.id === 'gpt-oss:120b')).toHaveLength(1);
    });
  });

  test('manual transcription models call Ollama without auto-advertising the endpoint', async () => {
    const record = buildRecord();
    const models = await withMockedFetch(
      request => {
        if (new URL(request.url).pathname === '/api/tags') return jsonResponse({ models: [] });
        throw new Error(`unexpected request ${request.url}`);
      },
      async () => await ollamaUpstreamRegistration.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{
          upstreamModelId: 'qwen-audio:latest',
          kind: 'generation',
          endpoints: { openaiAudioTranscriptions: {} },
          generation: { image_detail_original: true },
        }],
      }),
    );
    expect(models.map(model => model.kind)).toEqual(['transcription']);
    expect(models[0]?.generation).toBeUndefined();

    let observedHeaders: Headers | undefined;
    let observedForm: FormData | undefined;
    const run = await runPipeline(
      ollamaPipelines.openaiAudioTranscriptions,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: models[0]!,
        payload: {
          entries: [
            { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
            { name: 'model', value: 'public-model' },
          ],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async (url, init) => {
            observedHeaders = new Headers(init.headers);
            observedForm = await new Request(url, {
              method: init.method ?? 'POST',
              headers: init.headers as [string, string][],
              body: await readBodyInit(init.body),
            }).formData();
            return jsonResponse({ text: 'hello' });
          },
        },
      }),
    );

    expect(run.response.response.ok).toBe(true);
    if (run.response.response.ok) {
      expect(run.response.response.value.body).toEqual({ kind: 'json', value: { text: 'hello' } });
    }
    expect(observedForm?.get('model')).toBe('qwen-audio:latest');
    expect(observedHeaders?.get('authorization')).toBe('Bearer ollama_test');
    expect(observedHeaders?.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
  });

  test('auto-discovers speech capability models and streams /v1/audio/speech bytes', async () => {
    const record = buildRecord();
    const models = await withMockedFetch(
      request => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/tags') {
          return jsonResponse({ models: [{ name: 'kokoro:latest' }] });
        }
        if (pathname === '/api/show') {
          return jsonResponse({ capabilities: ['speech'] });
        }
        throw new Error(`unexpected request ${request.url}`);
      },
      async () => await ollamaUpstreamRegistration.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
      }),
    );

    expect(models).toHaveLength(1);
    expect(models[0]?.kind).toBe('speech');
    expect(models[0]?.endpoints).toEqual({ openaiAudioSpeech: {} });

    let observedUrl = '';
    let observedBody: unknown;
    const chunks: Uint8Array[] = [];
    await runPipeline(
      ollamaPipelines.openaiAudioSpeech,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: models[0]!,
        payload: { input: 'Hello Ollama', voice: 'af_heart', response_format: 'wav' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async (url, init) => {
            observedUrl = url;
            observedBody = JSON.parse(await new Response(await readBodyInit(init.body)).text());
            return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
              status: 200,
              headers: { 'content-type': 'audio/wav' },
            });
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            expect(item.ok).toBe(true);
            if (item.ok && item.value.kind === 'audio') chunks.push(item.value.chunk);
          }
        },
      },
    );

    expect(observedUrl).toBe('https://ollama.com/v1/audio/speech');
    expect(observedBody).toEqual({
      model: 'kokoro:latest',
      input: 'Hello Ollama',
      voice: 'af_heart',
      response_format: 'wav',
    });
    expect(chunks).toEqual([new Uint8Array([0x52, 0x49, 0x46, 0x46])]);
  });

  test('openaiChatCompletions posts to /v1/chat/completions with closed headers, renames max_completion_tokens, and validates expectedChoices', async () => {
    const record = buildRecord();
    const [upstreamModel] = await withMockedFetch(
      tagsAndShow,
      async () => await ollamaUpstreamRegistration.getModels(record, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }),
    );
    let chatUrl = '';
    let chatHeaders: Headers | undefined;
    let chatBody: { model: string; stream: boolean; max_tokens?: number; max_completion_tokens?: number } | undefined;

    const errors: string[] = [];
    const run = await runPipeline(
      ollamaPipelines.openaiChatCompletions,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: upstreamModel!,
        payload: { messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 32000, n: 2 },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async (url, init) => {
            chatUrl = url;
            chatHeaders = new Headers(init.headers);
            chatBody = await readBodyJson(init.body) as typeof chatBody;
            return sseResponse(
              'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-oss:120b","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
            );
          },
        },
      }),
      {
        onResponse: async (result, host) => {
          expect(result.response.ok).toBe(true);
          if (!result.response.ok) return;
          for await (const item of host.open(result.response.value.body)) {
            if (!item.ok) errors.push(item.error.kind);
          }
        },
      },
    );

    expect(run.background.every(item => item.status === 'fulfilled')).toBe(true);
    expect(errors).toEqual(['incomplete']);
    expect(chatUrl).toBe('https://ollama.com/v1/chat/completions');
    expect(Array.from(chatHeaders?.keys() ?? []).sort()).toEqual(['authorization', 'content-type']);
    expect(chatHeaders?.get('Authorization')).toBe('Bearer ollama_test');
    expect(chatBody?.model).toBe('gpt-oss:120b');
    expect(chatBody?.stream).toBe(true);
    expect(chatBody?.max_tokens).toBe(32000);
    expect('max_completion_tokens' in (chatBody ?? {})).toBe(false);
  });

  test.each([
    {
      limits: { max_completion_tokens: 0 } satisfies Partial<OpenAIChatCompletionsPayloadEx>,
      expected: { max_tokens: 0 },
      absent: ['max_completion_tokens'],
    },
    {
      limits: { max_tokens: null, max_completion_tokens: 128000 } satisfies Partial<OpenAIChatCompletionsPayloadEx>,
      expected: { max_tokens: null, max_completion_tokens: 128000 },
      absent: [],
    },
  ])('openaiChatCompletions renames max_completion_tokens copy-on-write for $limits', async ({ limits, expected, absent }) => {
    const record = buildRecord();
    const [model] = await withMockedFetch(
      tagsAndShow,
      async () => await ollamaUpstreamRegistration.getModels(record, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }),
    );
    const inputPayload: OpenAIChatCompletionsPayloadEx = {
      messages: [{ role: 'user', content: 'hi' }],
      ...limits,
    };
    const snapshotBefore = structuredClone(inputPayload);
    let sentBody: Record<string, unknown> | undefined;

    await runPipeline(
      ollamaPipelines.openaiChatCompletions,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: model!,
        payload: inputPayload,
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async (_url, init) => {
            sentBody = await readBodyJson(init.body);
            return sseResponse('data: [DONE]\n\n');
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) { /* drain */ }
          }
        },
      },
    );

    expect(inputPayload).toEqual(snapshotBefore);
    expect(sentBody).toMatchObject(expected);
    for (const key of absent) expect(key in (sentBody ?? {})).toBe(false);
  });

  test('decision decodes canonical System One response and arms probes when cloud usage is enabled', async () => {
    const record = buildRecord({
      id: 'up_ollama_decision',
      config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
    });
    const models = await withMockedFetch(
      request => new URL(request.url).pathname === '/api/tags' ? jsonResponse({ models: [] }) : new Response('', { status: 404 }),
      async () => await ollamaUpstreamRegistration.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{ upstreamModelId: 'decision-m', kind: 'decision', endpoints: { decision: {} } }],
      }),
    );
    const rawBody = '{"answers":{"ok":{"type":"noul","noul":0.95}}}';
    const seenUrls: string[] = [];
    let state: unknown = null;
    const repo: UpstreamRuntimeRepo = {
      recordUpstreamMetric: async () => {},
      upstreams: {
        getById: async () => ({ ...record, version: 1, state }),
        saveState: async (_id, mutate) => { state = mutate(state, 1); },
      },
    };

    const run = await runPipeline(
      ollamaPipelines.decision,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: models[0]!,
        payload: parseDecisionRequest('typesafe-systemone', {
          model: 'decision-m',
          state: 'evidence',
          questions: { ok: { type: 'noul', instructions: 'ok?' } },
        }).request,
      },
      stubUpstreamServices({
        repo,
        http: {
          fetcher: () => async url => {
            seenUrls.push(url);
            const path = new URL(url).pathname;
            if (path === '/api/usage') return Response.json(USAGE_TOTALS);
            if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
            if (path === '/api/me') return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
            return new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } });
          },
        },
      }),
    );

    expect(seenUrls[0]).toBe('https://ollama.com/v1/systemone');
    expect(seenUrls.slice(1).sort()).toEqual([
      'https://ollama.com/api/balance',
      'https://ollama.com/api/me',
      'https://ollama.com/api/usage',
    ]);
    expect(run.background).toHaveLength(1);
    expect(run.background[0]!.status).toBe('fulfilled');
    expect(run.response.response.ok).toBe(true);
    if (run.response.response.ok) {
      expect(run.response.response.value.head.status).toBe(200);
      expect(JSON.stringify(run.response.response.value.body.raw)).toBe(rawBody);
      expect(run.response.response.value.body.answers).toHaveLength(1);
      expect(run.response.response.value.body.answers[0]).toMatchObject({ type: 'noul', name: 'ok' });
    }
  });

  test('malformed 2xx decision response returns transport UpstreamContractError with upstream 200 head while still arming probes', async () => {
    const record = buildRecord({
      id: 'up_ollama_decision_malformed_200',
      config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
    });
    const models = await withMockedFetch(
      request => new URL(request.url).pathname === '/api/tags' ? jsonResponse({ models: [] }) : new Response('', { status: 404 }),
      async () => await ollamaUpstreamRegistration.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{ upstreamModelId: 'decision-m', kind: 'decision', endpoints: { decision: {} } }],
      }),
    );
    const seenPaths: string[] = [];
    let state: unknown = null;
    const repo: UpstreamRuntimeRepo = {
      recordUpstreamMetric: async () => {},
      upstreams: {
        getById: async () => ({ ...record, version: 1, state }),
        saveState: async (_id, mutate) => { state = mutate(state, 1); },
      },
    };

    const run = await runPipeline(
      ollamaPipelines.decision,
      {
        upstream: toUpstreamSnapshot({ ...record, version: 1 }),
        model: models[0]!,
        payload: parseDecisionRequest('typesafe-systemone', {
          model: 'decision-m',
          state: 'evidence',
          questions: { ok: { type: 'noul', instructions: 'ok?' } },
        }).request,
      },
      stubUpstreamServices({
        repo,
        http: {
          fetcher: () => async url => {
            const path = new URL(url).pathname;
            seenPaths.push(path);
            if (path === '/api/usage') return Response.json(USAGE_TOTALS);
            if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
            if (path === '/api/me') return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
            return new Response('not valid json', { status: 200, headers: { 'content-type': 'text/plain' } });
          },
        },
      }),
    );

    expect(run.response.response.ok).toBe(false);
    if (!run.response.response.ok) {
      expect(run.response.response.error.kind).toBe('transport');
      if (run.response.response.error.kind === 'transport') {
        expect(run.response.response.error.error).toBeInstanceOf(UpstreamContractError);
        expect(run.response.response.error.head?.status).toBe(200);
      }
    }
    expect(run.background).toHaveLength(1);
    expect(run.background[0]!.status).toBe('fulfilled');
    expect(seenPaths.slice(1).sort()).toEqual(['/api/balance', '/api/me', '/api/usage']);
  });

  test('covers openaiResponses (generate + compact), anthropicMessages, openaiCompletions, and openaiEmbeddings pipelines', async () => {
    const record = buildRecord();
    const snapshot = toUpstreamSnapshot({ ...record, version: 1 });
    const [model] = await withMockedFetch(
      tagsAndShow,
      async () => await ollamaUpstreamRegistration.getModels(record, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }),
    );
    const seen: Array<{ path: string; auth: string | null; beta: string | null; body: Record<string, unknown> }> = [];
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init.headers);
      seen.push({
        path,
        auth: headers.get('authorization'),
        beta: headers.get('anthropic-beta'),
        body: await readBodyJson(init.body),
      });
      if (path === '/v1/responses') {
        return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"gpt-oss:120b","output":[]}}\n\n');
      }
      if (path === '/v1/responses/compact') {
        return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      }
      if (path === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return jsonResponse({ ok: true });
    };

    const services = stubUpstreamServices({ http: { fetcher: () => fetcher } });
    const drain = async <Op extends ProtocolOp>(res: OperationResponse<Op>, host: HostScope) => {
      if (res.response.ok && isStream(res.response.value.body)) {
        for await (const item of host.open(res.response.value.body)) expect(item.ok).toBe(true);
      }
    };

    await runPipeline(
      ollamaPipelines.openaiResponses,
      { upstream: snapshot, model: model!, payload: { input: [] }, action: 'generate' },
      services,
      { onResponse: drain },
    );
    await runPipeline(
      ollamaPipelines.openaiResponses,
      { upstream: snapshot, model: model!, payload: { input: [], temperature: 0.5, store: false }, action: 'compact' },
      services,
      { onResponse: drain },
    );
    await runPipeline(
      ollamaPipelines.anthropicMessages,
      {
        upstream: snapshot,
        model: model!,
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services,
      { onResponse: drain },
    );
    await runPipeline(
      ollamaPipelines.openaiCompletions,
      { upstream: snapshot, model: model!, payload: { prompt: 'hi' } },
      services,
    );
    await runPipeline(
      ollamaPipelines.openaiEmbeddings,
      { upstream: snapshot, model: model!, payload: { input: 'hi' } },
      services,
    );

    expect(seen.map(item => item.path)).toEqual([
      '/v1/responses',
      '/v1/responses/compact',
      '/v1/messages',
      '/v1/completions',
      '/v1/embeddings',
    ]);
    expect(seen.every(item => item.auth === 'Bearer ollama_test')).toBe(true);
    expect(seen[0]!.body.stream).toBe(true);
    expect('stream' in seen[1]!.body).toBe(false);
    expect('temperature' in seen[1]!.body).toBe(false);
    expect('store' in seen[1]!.body).toBe(false);
    expect(seen[2]!.body.stream).toBe(true);
    expect(seen[2]!.beta).toBe('context-1m');
    expect('stream' in seen[3]!.body).toBe(false);
  });
});
