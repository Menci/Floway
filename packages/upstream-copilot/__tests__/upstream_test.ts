import { expect, test, vi } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../src/auth.ts';
import { copilotUpstreamPlugin } from '../src/index.ts';
import { emptyKnownModels, mergeKnownModels } from '../src/known-models.ts';
import { readCopilotUpstreamState, type CopilotUpstreamState } from '../src/state.ts';
import { directFetcher } from '@floway-dev/http';
import { compile, createHostScope, getHeader, isStream, type HttpHeaders, type Result, type Stream } from '@floway-dev/pipeline';
import { createInMemoryImageProcessor } from '@floway-dev/platform';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import {
  assertEquals,
  assertRejects,
  jsonResponse,
  sseResponse,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  hasFlag,
  toUpstreamSnapshot,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRequestPayload,
  type UpstreamRuntimeRepo,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';
import {
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
} from '@floway-dev/upstream/testing';

const buildCopilotUpstream = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => {
  const { config: overrideConfig, ...rest } = overrides;
  return {
    id: 'up_copilot',
    kind: 'copilot',
    name: 'GitHub Copilot (tester)',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    ...rest,
    config: overrideConfig ?? {
      githubHost: 'github.com',
      githubToken: `ghu_${crypto.randomUUID().replace(/-/g, '')}`,
      user: { id: 1, login: 'tester', name: 'Test User', avatar_url: 'https://example.com/avatar.png' },
    },
  };
};

interface CopilotTestRepo {
  copilotUpstream: UpstreamRecord;
  repo: UpstreamRuntimeRepo;
  setUpstreamState: (state: unknown) => void;
  getCurrentState: () => unknown;
  overrideSaveState: (impl: (id: string, mutate: (current: unknown) => unknown) => Promise<void>) => void;
}

const setupCopilotTest = async (recordOverrides: Partial<UpstreamRecord> = {}): Promise<CopilotTestRepo> => {
  let upstream = buildCopilotUpstream(recordOverrides);
  let saveStateImpl: (id: string, mutate: (current: unknown) => unknown) => Promise<void> = async (_id, mutate) => {
    const next = mutate(upstream.state);
    upstream = { ...upstream, state: next };
  };
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...upstream, version: 1 }),
      saveState: (id, mutate) => saveStateImpl(id, current => mutate(current, 1)),
    },
  });
  clearInProcessCopilotTokenCache();
  return {
    copilotUpstream: upstream,
    repo,
    setUpstreamState: state => { upstream = { ...upstream, state }; },
    getCurrentState: () => upstream.state,
    overrideSaveState: impl => { saveStateImpl = impl; },
  };
};

const runCopilotPipeline = async <Op extends UpstreamOp>(
  op: Op,
  upstreamRecord: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<Op>,
  options: { readonly headers?: HttpHeaders } = {},
): Promise<{
  readonly response: UpstreamPipelineResponse<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
}> => {
  const pipeline = copilotUpstreamPlugin.pipelines[op];
  if (pipeline === undefined) throw new Error(`Missing Copilot pipeline for ${op}`);
  const compiled = compile(pipeline);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => { bgTasks.push(promise); },
  });
  const services = stubUpstreamServices({
    fetcher: () => directFetcher,
    repo,
    imageProcessor: createInMemoryImageProcessor(),
  });
  const call = host.run(compiled, {
    'inbound.headers': options.headers ?? [],
    upstream: toUpstreamSnapshot(upstreamRecord),
    model,
    payload,
  }, services);
  const events: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];
  let response!: UpstreamPipelineResponse<Op>;
  try {
    response = await call;
    if (response.response.ok && isStream(response.response.value)) {
      const stream = response.response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
      for await (const item of host.open(stream)) events.push(item);
    }
  } finally {
    host.cancel(call);
    host.close();
  }
  await Promise.allSettled(bgTasks);
  return { response, events };
};

interface CopilotModelFixture {
  id: string;
  display_name?: string;
  capabilitiesType?: string;
  supported_endpoints?: string[];
  reasoningEfforts?: string[];
  maxContextWindowTokens?: number;
  maxPromptTokens?: number;
  maxOutputTokens?: number;
}

const copilotModels = (models: CopilotModelFixture[]) => ({
  object: 'list',
  data: models.map(model => ({
    id: model.id,
    name: model.id,
    ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
    version: '1',
    supported_endpoints: model.supported_endpoints ?? [],
    capabilities: {
      type: model.capabilitiesType ?? 'chat',
      limits: {
        ...(model.maxContextWindowTokens !== undefined ? { max_context_window_tokens: model.maxContextWindowTokens } : {}),
        ...(model.maxPromptTokens !== undefined ? { max_prompt_tokens: model.maxPromptTokens } : {}),
        ...(model.maxOutputTokens !== undefined ? { max_output_tokens: model.maxOutputTokens } : {}),
      },
      ...(model.reasoningEfforts !== undefined ? { supports: { reasoning_effort: model.reasoningEfforts } } : {}),
    },
  })),
});

const copilotPreflight = (request: Request): Response | null => {
  const url = new URL(request.url);
  if (url.hostname === 'update.code.visualstudio.com') return jsonResponse(['1.110.1']);
  if (url.pathname === '/copilot_internal/v2/token') {
    return jsonResponse({ token: 'copilot-access-token', expires_at: 4102444800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
  }
  return null;
};

const sseEvent = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const sseDone = (): string => 'data: [DONE]\n\n';

const anthropicMessagesSseBody = (): string =>
  sseEvent('message_start', {
    type: 'message_start',
    message: {
      container: null, diagnostics: null, stop_details: null,
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'claude-opus-4.6-fast',
      stop_reason: null,
      stop_sequence: null,
      usage: { cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, output_tokens_details: null, server_tool_use: null, service_tier: null, input_tokens: 5, output_tokens: 0 },
    },
  })
  + sseEvent('message_delta', {
    type: 'message_delta',
    delta: { container: null, stop_details: null, stop_reason: 'end_turn', stop_sequence: null },
    usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: 7 },
  })
  + sseEvent('message_stop', { type: 'message_stop' })
  + sseDone();

test('Copilot plugin exposes the highest-priority non-Claude endpoint', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-dual', supported_endpoints: ['/responses', '/chat/completions', '/v1/messages'] }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const models = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      assertEquals(models.map(model => model.id), ['gpt-dual']);
      assertEquals(models[0].endpoints, { openaiResponses: {} });
    },
  );
});

test('Copilot plugin owns the claude-* Anthropic Messages capability workaround', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let upstreamBody: Record<string, unknown> | undefined;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'claude-haiku-chat-listed', supported_endpoints: ['/chat/completions'] }]));
      }
      if (url.pathname === '/v1/messages') {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      assertEquals(upstreamModel.id, 'claude-haiku-chat-listed');
      assertEquals(upstreamModel.endpoints, { anthropicMessages: {} });

      await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        body: { model: upstreamModel.id, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] },
        anthropicBeta: [],
      });
    },
  );

  assertEquals(upstreamBody?.model, 'claude-haiku-chat-listed');
});

test('Copilot plugin selects raw variants that support the target endpoint', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let openaiResponsesBody: Record<string, unknown> | undefined;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(
          copilotModels([
            { id: 'claude-opus-4.7', supported_endpoints: ['/responses'], reasoningEfforts: ['medium'] },
            { id: 'claude-opus-4.7-xhigh', supported_endpoints: ['/v1/messages'], reasoningEfforts: ['xhigh'] },
          ]),
        );
      }
      if (url.pathname === '/responses') {
        openaiResponsesBody = (await request.json()) as Record<string, unknown>;
        return sseResponse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      await runCopilotPipeline('openaiResponses', copilotUpstream, repo, upstreamModel, {
        model: upstreamModel.id,
        input: [{
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'functions',
            description: '',
            tools: [{ type: 'function', name: 'lookup', description: 'Look up a record.', parameters: { type: 'object', properties: {} } }],
          }],
        }],
        reasoning: { effort: 'xhigh' },
      });
    },
  );

  assertEquals(openaiResponsesBody?.model, 'claude-opus-4.7');
});

test('Copilot plugin runs the OpenAI Responses stages on the compact path', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let openaiResponsesBody: Record<string, unknown> | undefined;
  let visionHeader: string | null = null;
  let initiatorHeader: string | null = null;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-resp', supported_endpoints: ['/responses'] }]));
      }
      if (url.pathname === '/responses') {
        openaiResponsesBody = (await request.json()) as Record<string, unknown>;
        visionHeader = request.headers.get('copilot-vision-request');
        initiatorHeader = request.headers.get('x-initiator');
        return jsonResponse({
          id: 'resp_test',
          object: 'response',
          model: 'gpt-resp',
          status: 'completed',
          output: [{ type: 'compaction', id: 'cmp_raw', encrypted_content: 'compacted state' }],
          incomplete_details: null,
          error: null,
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const { response } = await runCopilotPipeline('openaiResponsesCompact', copilotUpstream, repo, upstreamModel, {
        model: upstreamModel.id,
        input: [
          {
            type: 'additional_tools',
            role: 'developer',
            tools: [{
              type: 'namespace',
              name: 'functions',
              description: '',
              tools: [{ type: 'function', name: 'lookup', description: 'Look up a record.', parameters: { type: 'object', properties: {} } }],
            }],
          },
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'compact me' },
              { type: 'input_image', image_url: 'https://example.com/x.png', detail: 'auto' },
            ],
          },
        ],
        service_tier: 'priority',
      });

      if (!response.response.ok) throw new Error(`expected compaction result, got error: ${JSON.stringify(response.response.error)}`);
      assertEquals(response.response.value.object, 'response.compaction');
    },
  );

  if (!openaiResponsesBody) throw new Error('expected /responses to be hit');
  assertEquals('store' in openaiResponsesBody, false);
  assertEquals('service_tier' in openaiResponsesBody, false);
  const wireInput = openaiResponsesBody.input as Array<{ type: string; tools?: Array<{ description?: string }> }>;
  assertEquals(wireInput[0]?.type, 'additional_tools');
  assertEquals(wireInput[0]?.tools?.[0]?.description, 'Tools in the functions namespace.');
  assertEquals(wireInput.at(-1)?.type, 'compaction_trigger');
  assertEquals(visionHeader, 'true');
  assertEquals(initiatorHeader, 'user');
});

test('per-model provider default beats operator upstream override — Claude < 4.8 keeps the system rewrite', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest({
    flagOverrides: { 'rewrite-mid-conv-system-to-user': false },
  });

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([
          { id: 'claude-opus-4.6', supported_endpoints: ['/chat/completions'] },
          { id: 'claude-opus-4.8', supported_endpoints: ['/chat/completions'] },
          { id: 'gpt-test', supported_endpoints: ['/chat/completions'] },
        ]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const models = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const claude46 = models.find(m => m.id === 'claude-opus-4-6');
      const claude48 = models.find(m => m.id === 'claude-opus-4-8');
      const gpt = models.find(m => m.id === 'gpt-test');
      if (!claude46 || !claude48 || !gpt) throw new Error('expected all three models');
      assertEquals(hasFlag(claude46, 'rewrite-mid-conv-system-to-user'), true);
      assertEquals(hasFlag(claude48, 'rewrite-mid-conv-system-to-user'), false);
      assertEquals(hasFlag(gpt, 'rewrite-mid-conv-system-to-user'), false);
    },
  );
});

test('Copilot plugin forces stream=true for streaming endpoints and leaves count-tokens/embeddings alone', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const bodies: Record<string, Record<string, unknown>> = {};

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(
          copilotModels([
            { id: 'gpt-chat', supported_endpoints: ['/chat/completions'] },
            { id: 'gpt-resp', supported_endpoints: ['/responses'] },
            { id: 'claude-msg', supported_endpoints: ['/v1/messages'] },
            { id: 'emb-mini', supported_endpoints: ['/embeddings'] },
          ]),
        );
      }
      const path = url.pathname;
      bodies[path] = (await request.json()) as Record<string, unknown>;
      if (path === '/chat/completions') return sseResponse('data: [DONE]\n\n');
      if (path === '/responses') return sseResponse();
      if (path === '/v1/messages') return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (path === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
      if (path === '/embeddings') return jsonResponse({ object: 'list', data: [], model: 'emb-mini' });
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const models = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const byId = new Map(models.map(model => [model.id, model]));

      await runCopilotPipeline('openaiChatCompletions', copilotUpstream, repo, byId.get('gpt-chat')!, {
        model: 'gpt-chat',
        messages: [{ role: 'user', content: 'hi' }],
      });
      await runCopilotPipeline('openaiResponses', copilotUpstream, repo, byId.get('gpt-resp')!, {
        model: 'gpt-resp',
        input: [],
      });
      await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, byId.get('claude-msg')!, {
        body: { model: 'claude-msg', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCopilotPipeline('anthropicMessagesCountTokens', copilotUpstream, repo, byId.get('claude-msg')!, {
        body: { model: 'claude-msg', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCopilotPipeline('openaiEmbeddings', copilotUpstream, repo, byId.get('emb-mini')!, {
        model: 'emb-mini',
        input: 'hi',
      });
    },
  );

  assertEquals(bodies['/chat/completions'].stream, true);
  assertEquals(bodies['/responses'].stream, true);
  assertEquals(bodies['/v1/messages'].stream, true);
  assertEquals('stream' in bodies['/v1/messages/count_tokens'], false);
  assertEquals('stream' in bodies['/embeddings'], false);
  assertEquals(bodies['/embeddings'].input, ['hi']);
});

test('Copilot plugin merges known-models into the row as it stands after the fetch, not into the pre-fetch snapshot', async () => {
  const harness = await setupCopilotTest();

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        const current = readCopilotUpstreamState(harness.getCurrentState());
        harness.setUpstreamState({
          ...current,
          quotaSnapshot: { fetchedAt: 1, data: { observed_at: '2026-08-01T00:00:00.000Z', reset_at: null, quotas: {} } },
        } satisfies CopilotUpstreamState);
        return jsonResponse({ object: 'list', data: [{ id: 'm1', supported_endpoints: ['/v1/messages'] }] });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      await copilotUpstreamPlugin.getModels(harness.copilotUpstream, { fetcher: directFetcher, repo: harness.repo });
    },
  );

  const final = readCopilotUpstreamState(harness.getCurrentState());
  if (!final.knownModels) throw new Error('expected knownModels to be persisted');
  assertEquals(Object.keys(final.knownModels.models), ['m1']);
  if (!final.copilotToken) throw new Error('expected the minted token to survive the known-models write');
  assertEquals(final.quotaSnapshot?.fetchedAt, 1);
});

test('Copilot plugin throws when the upstream fetch fails — no in-provider fallback to stored projection', async () => {
  const harness = await setupCopilotTest();
  const seeded = mergeKnownModels(
    emptyKnownModels(),
    { object: 'list', data: [{ id: 'm-prior', name: 'm-prior', version: '1', supported_endpoints: ['/v1/messages'], capabilities: { type: 'chat', limits: {} } }] },
    Date.now(),
  );
  harness.setUpstreamState({ knownModels: seeded, copilotToken: null });

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') return new Response('unavailable', { status: 503 });
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      await assertRejects(() => copilotUpstreamPlugin.getModels(harness.copilotUpstream, { fetcher: directFetcher, repo: harness.repo }));
    },
  );
});

const fastModelCatalog = () =>
  copilotModels([
    { id: 'claude-opus-4.6', display_name: 'Claude Opus 4.6', supported_endpoints: ['/v1/messages'] },
    { id: 'claude-opus-4.6-fast', display_name: 'Claude Opus 4.6 (fast)', supported_endpoints: ['/v1/messages'] },
  ]);

const betaModelCatalog = () => copilotModels([
  { id: 'claude-opus-4.6', supported_endpoints: ['/v1/messages'], maxContextWindowTokens: 200_000 },
  { id: 'claude-opus-4.6-1m', supported_endpoints: ['/v1/messages'], maxContextWindowTokens: 1_000_000 },
]);

const betaIntent = ['context-1m-2025-08-07', 'advanced-tool-use-2025-11-20', 'unknown-beta'];

test('Copilot consumes Anthropic Messages beta intent before serializing its supported wire subset, emits usageModelKey on messages, and omits it on count_tokens', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let upstreamMessagesModel: unknown;
  let upstreamCountTokensModel: unknown;
  let upstreamBeta: string | null = null;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') return jsonResponse(betaModelCatalog());
      if (url.pathname === '/v1/messages') {
        upstreamMessagesModel = ((await request.json()) as Record<string, unknown>).model;
        upstreamBeta = request.headers.get('anthropic-beta');
        return sseResponse(anthropicMessagesSseBody());
      }
      if (url.pathname === '/v1/messages/count_tokens') {
        upstreamCountTokensModel = ((await request.json()) as Record<string, unknown>).model;
        return jsonResponse({ input_tokens: 42 });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const msgRun = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        body: { model: upstreamModel.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: betaIntent,
      });
      assertEquals(msgRun.response.usageModelKey, 'claude-opus-4.6-1m');

      const countRun = await runCopilotPipeline('anthropicMessagesCountTokens', copilotUpstream, repo, upstreamModel, {
        body: { model: upstreamModel.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: betaIntent,
      });
      // Non-billable count_tokens MUST omit usageModelKey even when a variant id was dispatched.
      assertEquals(countRun.response.usageModelKey, undefined);
      assertEquals(countRun.response.response, { ok: true, value: { input_tokens: 42 } });
    },
  );

  assertEquals(upstreamMessagesModel, 'claude-opus-4.6-1m');
  assertEquals(upstreamCountTokensModel, 'claude-opus-4.6-1m');
  assertEquals(upstreamBeta, 'advanced-tool-use-2025-11-20');
});

test('Copilot plugin routes speed=fast to the -fast raw variant, emits usageModelKey, and stamps usage.speed on the way out', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let upstreamBody: Record<string, unknown> | undefined;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') return jsonResponse(fastModelCatalog());
      if (url.pathname === '/v1/messages') {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return sseResponse(anthropicMessagesSseBody());
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      assertEquals(upstreamModel.id, 'claude-opus-4-6');

      const { response, events } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        body: { model: upstreamModel.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      });

      assertEquals(response.response.ok && isStream(response.response.value), true);
      assertEquals(response.usageModelKey, 'claude-opus-4.6-fast');

      const okVals = events.flatMap(item => (item.ok ? [item.value] : []));
      const messageStart = okVals.find(e => e.type === 'message_start');
      if (messageStart?.type !== 'message_start') throw new Error('expected message_start');
      assertEquals(messageStart.message.usage.speed, 'fast');

      const messageDelta = okVals.find(e => e.type === 'message_delta');
      if (messageDelta?.type !== 'message_delta') throw new Error('expected message_delta');
      assertEquals('speed' in messageDelta.usage, false);
    },
  );

  assertEquals(upstreamBody?.model, 'claude-opus-4.6-fast');
  if (!upstreamBody) throw new Error('expected /v1/messages to be hit');
  assertEquals('speed' in upstreamBody, false);
});

test('Copilot plugin carries the rewritten context-window failure status and headers and omits usageModelKey on error', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let callCount = 0;

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }]));
      }
      if (url.pathname === '/v1/messages') {
        callCount += 1;
        if (callCount === 1) {
          return new Response('Request body is too large for model context window', { status: 413 });
        }
        return jsonResponse({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'context_length_exceeded' },
        }, 400);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      for (const _attempt of [1, 2]) {
        const { response } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, model, {
          body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: [],
        });

        if (response.response.ok) throw new Error('expected rewritten context-window error');
        assertEquals(response.usageModelKey, undefined);
        assertEquals(response.response.error.status, 400);
        assertEquals(getHeader(response.response.error.headers ?? [], 'content-type'), 'application/json');
        assertEquals(response.response.error.body, {
          kind: 'json',
          value: {
            type: 'error',
            error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE },
          },
        });
      }
    },
  );
});

test('Copilot plugin returns HTTP 400 invalid_request_error with http.head: null when speed=fast hits a model without a -fast variant', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let anthropicMessagesHit = false;

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }]));
      }
      if (url.pathname === '/v1/messages') {
        anthropicMessagesHit = true;
        return sseResponse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const { response } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        body: { model: upstreamModel.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      });

      assertEquals(response['http.head'], null);
      assertEquals(response.usageModelKey, undefined);
      if (response.response.ok) throw new Error('expected 400 error');
      assertEquals(response.response.error.source, 'local');
      assertEquals(response.response.error.status, 400);
      assertEquals(response.response.error.body, {
        kind: 'json',
        value: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: "'claude-haiku-4-5' does not support the `speed` parameter.",
          },
        },
      });
    },
  );

  assertEquals(anthropicMessagesHit, false);
});

test('Copilot image edits keeps multipart uploads with pure Uint8Array serialization and multipart boundary', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let captured: { path: string; contentType: string | null; body: string } | undefined;

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse({
          object: 'list',
          data: [{
            id: 'gpt-image-2.5-flare',
            name: 'gpt-image-2.5-flare',
            version: '1',
            supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
            capabilities: { type: 'image', limits: {} },
          }],
        });
      }
      captured = {
        path: url.pathname,
        contentType: request.headers.get('content-type'),
        body: await request.text(),
      };
      return jsonResponse({ created: 1, data: [{ b64_json: 'AAAA' }] });
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const { response } = await runCopilotPipeline('openaiImagesEdits', copilotUpstream, repo, model, {
        images: [{
          type: 'upload',
          file: { name: 'in.png', mediaType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4E, 0x47]) },
        }],
        parameters: { prompt: 'make it blue' },
      });
      assertEquals(response['http.head']?.status, 200);
      assertEquals(response.response, { ok: true, value: { created: 1, data: [{ b64_json: 'AAAA' }] } });
    },
  );

  assertEquals(captured?.path, '/v1/images/edits');
  assertEquals(captured?.contentType?.startsWith('multipart/form-data; boundary='), true);
  assertEquals(captured?.body.includes('name="image"'), true);
  assertEquals(captured?.body.includes('name="prompt"'), true);
});

test('Copilot plugin persists the quota snapshot a data-plane response carries via scope.detach', async () => {
  const harness = await setupCopilotTest();

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }]));
      }
      if (url.pathname === '/chat/completions') {
        return sseResponse('data: [DONE]\n\n', 200, {
          'x-quota-snapshot-chat': 'ent=-1&ov=0.0&ovPerm=false&rem=100.0&rst=2026-09-01T00%3A00%3A00Z&totRem=-1',
          'x-quota-snapshot-premium_interactions': 'ent=300&ov=0.0&ovPerm=false&rem=90.0&rst=2026-09-01T00%3A00%3A00Z&totRem=270',
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(harness.copilotUpstream, { fetcher: directFetcher, repo: harness.repo });
      await runCopilotPipeline('openaiChatCompletions', harness.copilotUpstream, harness.repo, model, {
        model: model.id,
        messages: [{ role: 'user', content: 'hi' }],
      });
    },
  );

  const snapshot = readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot;
  assertEquals(snapshot?.data.quotas.premium_interactions.quota_remaining, 270);
  assertEquals(snapshot?.data.quotas.chat.unlimited, true);
  assertEquals(snapshot?.data.reset_at, '2026-09-01T00:00:00Z');
});

test('Copilot plugin returns the upstream response when passive quota headers are malformed', async () => {
  const harness = await setupCopilotTest();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }]));
      }
      if (url.pathname === '/chat/completions') {
        return sseResponse('data: [DONE]\n\n', 200, {
          'x-quota-snapshot-premium_interactions': 'ent=-2&ov=0.0&ovPerm=false&rem=0.0&rst=2026-09-01T00%3A00%3A00Z&totRem=0',
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(harness.copilotUpstream, { fetcher: directFetcher, repo: harness.repo });
      const { response } = await runCopilotPipeline('openaiChatCompletions', harness.copilotUpstream, harness.repo, model, {
        model: model.id,
        messages: [{ role: 'user', content: 'hi' }],
      });
      assertEquals(response.response.ok && isStream(response.response.value), true);
    },
  );

  assertEquals(readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot, null);
  warn.mockRestore();
});

test('Copilot plugin merges the -fast raw variant and reaches it through service_tier with usageModelKey', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const sent: Record<string, unknown>[] = [];
  const usageKeys: (string | undefined)[] = [];
  let listed: string[] = [];

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(
          copilotModels([
            { id: 'gpt-5.6-sol', supported_endpoints: ['/responses'] },
            { id: 'gpt-5.6-sol-fast', supported_endpoints: ['/responses'] },
            { id: 'grok-code-fast', supported_endpoints: ['/responses'] },
          ]),
        );
      }
      if (url.pathname === '/responses') {
        sent.push((await request.json()) as Record<string, unknown>);
        return sseResponse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const models = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      listed = models.map(model => model.id);
      const sol = models.find(model => model.id === 'gpt-5.6-sol')!;

      for (const tier of [undefined, 'priority', 'fast', 'flex'] as const) {
        const { response } = await runCopilotPipeline('openaiResponses', copilotUpstream, repo, sol, {
          model: sol.id,
          input: [],
          ...(tier !== undefined ? { service_tier: tier } : {}),
        });
        usageKeys.push(response.usageModelKey);
      }
    },
  );

  assertEquals(listed, ['gpt-5.6-sol', 'grok-code-fast']);
  assertEquals(sent.map(body => body.model), ['gpt-5.6-sol', 'gpt-5.6-sol-fast', 'gpt-5.6-sol-fast', 'gpt-5.6-sol']);
  assertEquals(sent.every(body => !('service_tier' in body)), true);
  assertEquals(usageKeys, [undefined, 'gpt-5.6-sol-fast', 'gpt-5.6-sol-fast', undefined]);
});

test('Copilot plugin derives decision endpoints and returns parsed buffered bodies for System One and OpenAI Decisions', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const sent: { path: string; body: Record<string, unknown> }[] = [];

  await withMockedFetch(
    async request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(
          copilotModels([
            { id: 'microsoft-decision-1', supported_endpoints: ['/v1/systemone'] },
            { id: 'gpt-6-luna-decisions', capabilitiesType: 'decisions', supported_endpoints: ['/v1/decisions'] },
          ]),
        );
      }
      if (url.pathname === '/v1/systemone') {
        sent.push({ path: url.pathname, body: (await request.json()) as Record<string, unknown> });
        return jsonResponse({
          model: 'microsoft-decision-1',
          answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.99, probabilities: { engineering: 0.99, billing: 0.01 } } },
          usage: { input_tokens: 56, output_tokens: 1 },
        });
      }
      if (url.pathname === '/v1/decisions') {
        sent.push({ path: url.pathname, body: (await request.json()) as Record<string, unknown> });
        return jsonResponse({
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'p', probability: 1 }],
          usage: { input_tokens: 158, output_tokens: 0 },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const models = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const systemOne = models.find(model => model.id === 'microsoft-decision-1')!;
      assertEquals(systemOne.kind, 'decision');
      assertEquals(systemOne.endpoints, { decision: {} });
      assertEquals(systemOne.decisionTarget, { protocol: 'typesafe-systemone' });
      assertEquals(systemOne.pricing !== undefined, true);

      const parsedSysOne = parseDecisionRequest('typesafe-systemone', {
        model: 'microsoft-decision-1',
        state: 'The API returns 500 on every call.',
        questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
      });
      const sysOneRun = await runCopilotPipeline('decision', copilotUpstream, repo, systemOne, parsedSysOne.request);
      assertEquals(sysOneRun.response['http.head']?.status, 200);
      if (!sysOneRun.response.response.ok) throw new Error('expected buffered result');
      expect(sysOneRun.response.response.value).toMatchObject({
        kind: 'json',
        value: { model: 'microsoft-decision-1' },
      });

      const openaiDec = models.find(model => model.id === 'gpt-6-luna-decisions')!;
      assertEquals(openaiDec.decisionTarget, { protocol: 'openai-decisions' });
      assertEquals(openaiDec.pricing !== undefined, true);
      const parsedOpenAI = parseDecisionRequest('openai-decisions', {
        model: 'gpt-6-luna-decisions',
        input: 'The API returns 500 on every call.',
        questions: [{ type: 'predicate', name: 'p', instructions: 'Is this a bug?' }],
      });
      const openaiRun = await runCopilotPipeline('decision', copilotUpstream, repo, openaiDec, parsedOpenAI.request);
      assertEquals(openaiRun.response['http.head']?.status, 200);
      if (!openaiRun.response.response.ok) throw new Error('expected buffered result');
      expect(openaiRun.response.response.value).toMatchObject({
        kind: 'json',
        value: { model: 'gpt-6-luna' },
      });
    },
  );

  assertEquals(sent.map(entry => entry.path), ['/v1/systemone', '/v1/decisions']);
  assertEquals(sent[0].body.model, 'microsoft-decision-1');
  assertEquals(sent[1].body.model, 'gpt-6-luna-decisions');
});

test('Copilot Chat Completions honors payload.n expectedChoices stream completeness', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const incompleteForTwo = 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"gpt-chat","choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}\n\n';

  await withMockedFetch(
    request => {
      const pre = copilotPreflight(request);
      if (pre) return pre;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }]));
      }
      if (url.pathname === '/chat/completions') {
        return sseResponse(incompleteForTwo);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      const { events } = await runCopilotPipeline('openaiChatCompletions', copilotUpstream, repo, model, {
        model: model.id,
        messages: [{ role: 'user', content: 'hi' }],
        n: 2,
      });
      const last = events.at(-1);
      expect(last?.ok).toBe(false);
      if (last && !last.ok) expect(last.error.kind).toBe('incomplete');
    },
  );
});

test('Copilot token endpoint 429 + Retry-After surfaces as failover-eligible ProtocolError with http.head: null', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const model: UpstreamModel = {
    id: 'gpt-chat',
    upstreamModelId: 'gpt-chat',
    limits: {},
    kind: 'chat',
    endpoints: { openaiChatCompletions: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
    upstreamData: { rawModels: [{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }] },
  };

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        return new Response('rate limit exceeded', {
          status: 429,
          headers: { 'retry-after': '17' },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const { response } = await runCopilotPipeline('openaiChatCompletions', copilotUpstream, repo, model, {
        model: model.id,
        messages: [{ role: 'user', content: 'hi' }],
      });
      assertEquals(response['http.head'], null);
      if (response.response.ok) throw new Error('expected 429 ProtocolError');
      assertEquals(response.response.error.source, 'upstream');
      assertEquals(response.response.error.status, 429);
      assertEquals(getHeader(response.response.error.headers ?? [], 'retry-after'), '17');
      assertEquals(response.response.error.body, { kind: 'text', text: 'rate limit exceeded' });
    },
  );
});
