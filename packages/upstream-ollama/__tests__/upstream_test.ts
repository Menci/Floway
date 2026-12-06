import { describe, expect, test } from 'vitest';

import { ollamaUpstreamPlugin } from '../src/index.ts';
import { compile, createHostScope, type HostScope } from '@floway-dev/pipeline';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import { jsonResponse, sseResponse, stubUpstreamRuntimeRepo, stubUpstreamServices, testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamOp,
  type UpstreamPipelineEntryFacts,
  type UpstreamPipelineExitFacts,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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
  flagOverrides: {},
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
    return new Response('not found', { status: 404 });
  }
  return new Response('unexpected', { status: 500 });
};

const runOllamaPipeline = async <Op extends UpstreamOp>(
  op: Op,
  facts: UpstreamPipelineEntryFacts<Op>,
  fetcher: Fetcher,
  onAnswer?: (answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineExitFacts<Op>> => {
  const compiled = compile(ollamaUpstreamPlugin.pipelines[op]!);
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
  const background = await Promise.allSettled(bgTasks);
  expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  return answer;
};

describe('ollamaUpstreamPlugin', () => {
  test('getModels projects chat and embedding models from their capabilities with array enabledFlags', async () => {
    await withMockedFetch(tagsAndShow, async () => {
      const models = await ollamaUpstreamPlugin.getModels(buildRecord(), {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
      });
      const gptoss = models.find(m => m.id === 'gpt-oss:120b')!;
      expect(gptoss.kind).toBe('chat');
      expect(Array.isArray(gptoss.enabledFlags)).toBe(true);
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
    });
  });

  test('getModels merges manual overrides in front of auto-fetched models and drops the auto duplicate', async () => {
    await withMockedFetch(tagsAndShow, async () => {
      const models = await ollamaUpstreamPlugin.getModels(buildRecord(), {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{
          upstreamModelId: 'gpt-oss:120b',
          kind: 'chat',
          endpoints: { openaiChatCompletions: {} },
          display_name: 'Pinned 120B',
          chat: { image_detail_original: true },
          pricing: { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] },
        }],
      });
      expect(models[0]!.id).toBe('gpt-oss:120b');
      expect(models[0]!.display_name).toBe('Pinned 120B');
      expect(Object.keys(models[0]!.endpoints)).toEqual(['openaiChatCompletions']);
      expect(models[0]!.chat).toEqual({ image_detail_original: true });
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
      async () => await ollamaUpstreamPlugin.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{
          upstreamModelId: 'qwen-audio:latest',
          kind: 'chat',
          endpoints: { openaiAudioTranscriptions: {} },
          chat: { image_detail_original: true },
        }],
      }),
    );
    expect(models.map(model => model.kind)).toEqual(['transcription']);
    expect(models[0]?.chat).toBeUndefined();

    let observedHeaders: Headers | undefined;
    let observedForm: FormData | undefined;
    const answer = await runOllamaPipeline(
      'openaiAudioTranscriptions',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: models[0]!,
        payload: {
          entries: [
            { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
            { name: 'model', value: 'public-model' },
          ],
        },
      },
      async (url, init) => {
        observedHeaders = new Headers(init.headers);
        observedForm = await new Request(url, {
          method: init.method ?? 'POST',
          headers: init.headers as [string, string][],
          body: init.body as BodyInit,
        }).formData();
        return jsonResponse({ text: 'hello' });
      },
    );

    expect(answer.outcome.kind).toBe('result');
    if (answer.outcome.kind === 'result') {
      expect(JSON.parse(textDecoder.decode(answer.outcome.value))).toEqual({ text: 'hello' });
    }
    expect(observedForm?.get('model')).toBe('qwen-audio:latest');
    expect(observedHeaders?.get('authorization')).toBe('Bearer ollama_test');
  });

  test('openaiChatCompletions posts to /v1/chat/completions, renames max_completion_tokens, drops inbound headers, and validates expectedChoices', async () => {
    const record = buildRecord();
    const [upstreamModel] = await withMockedFetch(
      tagsAndShow,
      async () => await ollamaUpstreamPlugin.getModels(record, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }),
    );
    let chatUrl = '';
    let chatHeaders: Headers | undefined;
    let chatBody: { model: string; stream: boolean; max_tokens?: number; max_completion_tokens?: number } | undefined;

    const errors: string[] = [];
    const answer = await runOllamaPipeline(
      'openaiChatCompletions',
      {
        'http.headers': [['x-client-leak', 'drop']],
        upstream: toUpstreamSnapshot(record),
        model: upstreamModel!,
        payload: { model: 'gpt-oss:120b', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 32000, n: 2 },
      },
      async (url, init) => {
        chatUrl = url;
        chatHeaders = new Headers(init.headers);
        chatBody = JSON.parse(await new Response(init.body).text()) as typeof chatBody;
        return sseResponse(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-oss:120b","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
        );
      },
      async (result, host) => {
        expect(result.outcome.kind).toBe('stream');
        if (result.outcome.kind !== 'stream') return;
        for await (const item of host.openStream(result.outcome.stream)) {
          if (!item.ok) errors.push(item.error.kind);
        }
      },
    );

    expect('usageModelKey' in answer).toBe(false);
    expect(errors).toEqual(['incomplete']);
    expect(chatUrl).toBe('https://ollama.com/v1/chat/completions');
    expect(chatHeaders?.get('Authorization')).toBe('Bearer ollama_test');
    expect(chatHeaders?.get('x-client-leak')).toBeNull();
    expect(chatBody?.model).toBe('gpt-oss:120b');
    expect(chatBody?.stream).toBe(true);
    expect(chatBody?.max_tokens).toBe(32000);
    expect('max_completion_tokens' in (chatBody ?? {})).toBe(false);
  });

  test('decision returns raw Uint8Array bytes over System One without arming probes', async () => {
    const record = buildRecord();
    const models = await withMockedFetch(
      request => new URL(request.url).pathname === '/api/tags' ? jsonResponse({ models: [] }) : new Response('', { status: 404 }),
      async () => await ollamaUpstreamPlugin.getModels(record, {
        fetcher: testFetcher,
        repo: stubUpstreamRuntimeRepo(),
        manualModels: [{ upstreamModelId: 'decision-m', kind: 'decision', endpoints: { decision: {} } }],
      }),
    );
    const rawBody = '{"answers":[{"type":"noul","name":"ok","noul":0.95}]}';
    let observedUrl = '';

    const answer = await runOllamaPipeline(
      'decision',
      {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: models[0]!,
        payload: parseDecisionRequest('typesafe-systemone', {
          model: 'decision-m',
          state: 'evidence',
          questions: { ok: { type: 'noul', instructions: 'ok?' } },
        }).request,
      },
      async url => {
        observedUrl = url;
        return new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    );

    expect(observedUrl).toBe('https://ollama.com/v1/systemone');
    expect(answer.outcome.kind).toBe('result');
    if (answer.outcome.kind === 'result') {
      expect(answer.outcome.value).toBeInstanceOf(Uint8Array);
      expect(textDecoder.decode(answer.outcome.value)).toBe(rawBody);
    }
  });

  test('covers openaiResponses, openaiResponsesCompact, anthropicMessages, openaiCompletions, and openaiEmbeddings pipelines', async () => {
    const record = buildRecord();
    const snapshot = toUpstreamSnapshot(record);
    const [model] = await withMockedFetch(
      tagsAndShow,
      async () => await ollamaUpstreamPlugin.getModels(record, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }),
    );
    const seen: Array<{ path: string; auth: string | null; beta: string | null; body: Record<string, unknown> }> = [];
    const fetcher: Fetcher = async (url, init) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init.headers);
      seen.push({
        path,
        auth: headers.get('authorization'),
        beta: headers.get('anthropic-beta'),
        body: JSON.parse(await new Response(init.body).text()) as Record<string, unknown>,
      });
      if (path === '/v1/responses') {
        return sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"gpt-oss:120b","output":[]}}\n\n');
      }
      if (path === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return jsonResponse({ ok: true });
    };

    const drain = async <Op extends UpstreamOp>(answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => {
      if (answer.outcome.kind === 'stream') {
        for await (const item of host.openStream(answer.outcome.stream)) expect(item.ok).toBe(true);
      }
    };

    await runOllamaPipeline('openaiResponses', { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-oss:120b', input: [] } }, fetcher, drain);
    await runOllamaPipeline('openaiResponsesCompact', { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-oss:120b', input: [] } }, fetcher);
    await runOllamaPipeline('anthropicMessages', {
      'http.headers': [],
      upstream: snapshot,
      model: model!,
      payload: { body: { model: 'gpt-oss:120b', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: ['context-1m'] },
    }, fetcher, drain);
    await runOllamaPipeline('openaiCompletions', { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-oss:120b', prompt: 'hi' } }, fetcher);
    await runOllamaPipeline('openaiEmbeddings', { 'http.headers': [], upstream: snapshot, model: model!, payload: { model: 'gpt-oss:120b', input: 'hi' } }, fetcher);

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
    expect(seen[2]!.body.stream).toBe(true);
    expect(seen[2]!.beta).toBe('context-1m');
    expect('stream' in seen[3]!.body).toBe(false);
  });
});
