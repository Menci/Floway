import { test } from 'vitest';

import { ollamaUpstreamPlugin } from '../src/index.ts';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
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

const getModels = (record: UpstreamRecord, manualModels?: readonly UpstreamModelConfig[]) =>
  ollamaUpstreamPlugin.getModels(record, {
    fetcher: testFetcher,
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
  const pipeline = ollamaUpstreamPlugin.pipelines[op];
  assertExists(pipeline);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record),
    model,
    payload,
  }, {
    services: stubUpstreamServices({ fetcher: async () => testFetcher }),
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

test('getModels projects chat and embedding models from their capabilities', async () => {
  const record = buildRecord();
  await withMockedFetch(tagsAndShow, async () => {
    const models = await getModels(record);
    const gptoss = models.find(m => m.id === 'gpt-oss:120b')!;
    assertEquals(gptoss.kind, 'chat');
    assertEquals(Object.keys(gptoss.endpoints).sort(), ['anthropicMessages', 'openaiChatCompletions', 'openaiCompletions', 'openaiResponses']);
    assertEquals(gptoss.limits.max_context_window_tokens, 131072);
    assertEquals(gptoss.opaqueBlobCompatibilityScope, { bindToUpstream: true });
    // OLLAMA_MODEL_PRICING covers gpt-oss:120b, so pricing flows through into
    // the UpstreamModel on the auto path.
    assertEquals(gptoss.pricing?.entries[0]?.rates.input_tokens, '0.00000015');
    assertEquals(gptoss.pricing?.entries[0]?.rates.output_tokens, '0.0000006');
    const embed = models.find(m => m.id === 'nomic-embed-text:latest')!;
    assertEquals(embed.kind, 'embedding');
    assertEquals(Object.keys(embed.endpoints), ['openaiEmbeddings']);
  });
});

test('getModels merges manual overrides in front of auto-fetched models and drops the auto duplicate', async () => {
  const record = buildRecord();
  await withMockedFetch(tagsAndShow, async () => {
    const models = await getModels(record, [{
      upstreamModelId: 'gpt-oss:120b',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      display_name: 'Pinned 120B',
      chat: { image_detail_original: true },
      pricing: { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] },
    }]);
    // Manual entry appears first; the auto duplicate is filtered out so the
    // public id resolves to the manual entry's narrower endpoints map.
    assertEquals(models[0]?.id, 'gpt-oss:120b');
    assertEquals(models[0]?.display_name, 'Pinned 120B');
    assertEquals(Object.keys(models[0]?.endpoints ?? {}), ['openaiChatCompletions']);
    assertEquals(models[0]?.chat, { image_detail_original: true });
    assertEquals(models[0]?.opaqueBlobCompatibilityScope, { bindToUpstream: true });
    assertEquals(models[0]?.pricing, { entries: [{ rates: { input_tokens: '99', output_tokens: '99' } }] });
    // No duplicate gpt-oss:120b further down.
    assertEquals(models.filter(m => m.id === 'gpt-oss:120b').length, 1);
  });
});

test('manual transcription models call Ollama without auto-advertising the endpoint', async () => {
  const record = buildRecord();
  let transcription: Request | undefined;
  await withMockedFetch(
    async request => {
      const path = new URL(request.url).pathname;
      if (path === '/api/tags') return jsonResponse({ models: [] });
      if (path === '/v1/audio/transcriptions') {
        transcription = request;
        return jsonResponse({ text: 'hello' });
      }
      throw new Error(`unexpected request ${request.url}`);
    },
    async () => {
      const models = await getModels(record, [{ upstreamModelId: 'qwen-audio:latest', kind: 'chat', endpoints: { openaiAudioTranscriptions: {} }, chat: { image_detail_original: true } }]);
      assertEquals(models.map(model => model.kind), ['transcription']);
      assertEquals(models[0]?.chat, undefined);
      assertExists(models[0]);
      await runOp('openaiAudioTranscriptions', record, models[0], {
        entries: [
          { name: 'file', value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new TextEncoder().encode('audio') } },
          { name: 'model', value: 'public-model' },
        ],
      });
    },
  );
  assertExists(transcription);
  const form = await transcription.formData();
  assertEquals(form.get('model'), 'qwen-audio:latest');
  assertEquals(transcription.headers.get('authorization'), 'Bearer ollama_test');
});

test('chat pipeline POSTs to /v1/chat/completions with upstream model id, Bearer header, and renamed output cap', async () => {
  const record = buildRecord();
  let chatRequest: Request | null = null;
  let chatBody: unknown = null;

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.pathname === '/api/tags') {
        return jsonResponse({ models: [{ name: 'gpt-oss:120b' }] });
      }
      if (url.pathname === '/api/show') {
        return jsonResponse({
          capabilities: ['completion'],
          details: { family: 'gptoss' },
          model_info: { 'general.architecture': 'gptoss', 'gptoss.context_length': 131072 },
        });
      }
      if (url.pathname === '/v1/chat/completions') {
        chatRequest = request;
        chatBody = await request.json();
        return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('unexpected', { status: 500 });
    },
    async () => {
      const [upstreamModel] = await getModels(record);
      assertExists(upstreamModel);
      const result = await runOp('openaiChatCompletions', record, upstreamModel, {
        model: 'gpt-oss:120b',
        messages: [{ role: 'user', content: 'hi' }],
        max_completion_tokens: 32000,
      });
      assertEquals(result.outcome.kind, 'stream');
      assertEquals(result.usageModelKey, undefined);
    },
  );

  assertEquals(chatRequest!.url, 'https://ollama.com/v1/chat/completions');
  assertEquals(chatRequest!.headers.get('Authorization'), 'Bearer ollama_test');
  const body = chatBody as { model: string; stream: boolean; max_tokens?: number; max_completion_tokens?: number };
  assertEquals(body.model, 'gpt-oss:120b');
  assertEquals(body.stream, true);
  // Ollama reads only `max_tokens` into `num_predict`.
  assertEquals(body.max_tokens, 32000);
  assertEquals('max_completion_tokens' in body, false);
});
