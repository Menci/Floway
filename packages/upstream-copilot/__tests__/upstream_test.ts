import { expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../src/auth.ts';
import { copilotUpstreamPlugin } from '../src/index.ts';
import { emptyKnownModels, mergeKnownModels } from '../src/known-models.ts';
import { copilotPipelines } from '../src/pipelines/index.ts';
import { readCopilotUpstreamState, type CopilotUpstreamState } from '../src/state.ts';
import { directFetcher } from '@floway-dev/http';
import { getHeader, isStream, type Pipeline, type Result, type Stream } from '@floway-dev/pipeline';
import { createInMemoryImageProcessor } from '@floway-dev/platform';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import {
  assertEquals,
  assertRejects,
  jsonResponse,
  runPipeline,
  sseResponse,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  hasFlag,
  toUpstreamSnapshot,
  type HttpCaptureRequest,
  type UpstreamModel,
  type UpstreamOpRequestFields,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRequestPayload,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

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

type CopilotPipelineOp = keyof typeof copilotPipelines;

const runCopilotPipeline = async <Op extends CopilotPipelineOp>(
  op: Op,
  upstreamRecord: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  model: UpstreamModel,
  requestFields: UpstreamOpRequestFields<Op> & { readonly payload: UpstreamRequestPayload<Op> },
  options: { readonly capturedRequests?: HttpCaptureRequest[] } = {},
): Promise<{
  readonly response: UpstreamPipelineResponse<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
}> => {
  assertEquals(copilotUpstreamPlugin.pipelines, copilotPipelines);
  type ClosedRequest = {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly payload: UpstreamRequestPayload<Op>;
  } & UpstreamOpRequestFields<Op>;
  const pipeline = copilotPipelines[op] as Pipeline<ClosedRequest, UpstreamPipelineResponse<Op>, UpstreamServices>;
  const capturedRequests = options.capturedRequests;
  const capture = capturedRequests === undefined
    ? undefined
    : (req: HttpCaptureRequest) => {
        capturedRequests.push(req);
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      };
  const services = stubUpstreamServices({
    http: {
      fetcher: () => directFetcher,
      ...(capture === undefined ? {} : { capture }),
    },
    repo,
    imageProcessor: createInMemoryImageProcessor(),
  });
  const events: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];
  const request: ClosedRequest = {
    ...requestFields,
    upstream: toUpstreamSnapshot({ ...upstreamRecord, version: 1 }),
    model,
  };
  const run = await runPipeline(
    pipeline,
    request,
    services,
    {
      onResponse: async (res, host) => {
        if (res.response.ok && isStream(res.response.value)) {
          const stream = res.response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
          for await (const item of host.open(stream)) events.push(item);
        }
      },
    },
  );
  return { response: run.response, events };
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
      assertEquals(models[0]?.endpoints, { openaiResponses: {} });
    },
  );
});

test('Copilot plugin owns the claude-* Anthropic Messages capability workaround and excludes token exchange from http.capture', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let upstreamBody: Record<string, unknown> | undefined;
  const capturedRequests: HttpCaptureRequest[] = [];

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
      if (!upstreamModel) throw new Error('expected model');
      assertEquals(upstreamModel.id, 'claude-haiku-chat-listed');
      assertEquals(upstreamModel.endpoints, { anthropicMessages: {} });

      // Clear token cache so the pipeline itself performs a live token exchange.
      clearInProcessCopilotTokenCache();
      await runCopilotPipeline(
        'anthropicMessages',
        copilotUpstream,
        repo,
        upstreamModel,
        {
          payload: { max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] },
          anthropicBeta: [],
        },
        { capturedRequests },
      );
    },
  );

  assertEquals(upstreamBody?.model, 'claude-haiku-chat-listed');
  // Token exchange uses raw services.http.fetcher so only the data-plane POST enters dump capture.
  assertEquals(capturedRequests.map(req => new URL(req.url).pathname), ['/v1/messages']);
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
      if (!upstreamModel) throw new Error('expected model');
      await runCopilotPipeline('openaiResponses', copilotUpstream, repo, upstreamModel, {
        payload: {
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
        },
      });
    },
  );

  assertEquals(openaiResponsesBody?.model, 'claude-opus-4.7');
});

test('Copilot plugin runs OpenAI Responses prep on compact and sends x-initiator: agent after appending compaction_trigger', async () => {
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
      if (!upstreamModel) throw new Error('expected model');
      const { response } = await runCopilotPipeline('openaiResponsesCompact', copilotUpstream, repo, upstreamModel, {
        payload: {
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
        },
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
  assertEquals(initiatorHeader, 'agent');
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
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      });
      await runCopilotPipeline('openaiResponses', copilotUpstream, repo, byId.get('gpt-resp')!, {
        payload: { input: [] },
      });
      await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, byId.get('claude-msg')!, {
        payload: { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCopilotPipeline('anthropicMessagesCountTokens', copilotUpstream, repo, byId.get('claude-msg')!, {
        payload: { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      });
      await runCopilotPipeline('openaiEmbeddings', copilotUpstream, repo, byId.get('emb-mini')!, {
        payload: { input: 'hi' },
      });
    },
  );

  assertEquals(bodies['/chat/completions']?.stream, true);
  assertEquals(bodies['/responses']?.stream, true);
  assertEquals(bodies['/v1/messages']?.stream, true);
  assertEquals('stream' in bodies['/v1/messages/count_tokens']!, false);
  assertEquals('stream' in bodies['/embeddings']!, false);
  assertEquals(bodies['/embeddings']?.input, ['hi']);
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

test('Copilot consumes Anthropic Messages beta intent before serializing its supported wire subset and emits resolved model on both messages and count_tokens', async () => {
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
      if (!upstreamModel) throw new Error('expected model');
      const msgRun = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: betaIntent,
      });
      if (!msgRun.response.response.ok) throw new Error('expected ok');
      assertEquals(msgRun.response.model?.upstreamModelId, 'claude-opus-4.6-1m');

      const countRun = await runCopilotPipeline('anthropicMessagesCountTokens', copilotUpstream, repo, upstreamModel, {
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: betaIntent,
      });
      if (!countRun.response.response.ok) throw new Error('expected ok');
      assertEquals(countRun.response.model?.upstreamModelId, 'claude-opus-4.6-1m');
      assertEquals(countRun.response.response.value, { input_tokens: 42 });
    },
  );

  assertEquals(upstreamMessagesModel, 'claude-opus-4.6-1m');
  assertEquals(upstreamCountTokensModel, 'claude-opus-4.6-1m');
  assertEquals(upstreamBeta, 'advanced-tool-use-2025-11-20');
});

test('Copilot plugin routes speed=fast to the -fast raw variant, emits resolved model, and stamps usage.speed on the way out', async () => {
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
      if (!upstreamModel) throw new Error('expected model');
      assertEquals(upstreamModel.id, 'claude-opus-4-6');

      const { response, events } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      });

      if (!response.response.ok) throw new Error('expected ok');
      assertEquals(isStream(response.response.value), true);
      assertEquals(response.model?.upstreamModelId, 'claude-opus-4.6-fast');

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

test('Copilot plugin rewrites context-window errors to 400 protocol errors while preserving upstream response headers', async () => {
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
          return new Response('Request body is too large for model context window', {
            status: 413,
            headers: {
              'x-request-id': 'req_trace_413',
              'content-length': '50',
              'content-encoding': 'gzip',
            },
          });
        }
        return new Response(JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'context_length_exceeded' },
        }), {
          status: 400,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req_trace_400' },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      if (!model) throw new Error('expected model');
      for (const expected of [
        { traceId: 'req_trace_413', contentLength: '50', contentEncoding: 'gzip' },
        { traceId: 'req_trace_400', contentLength: undefined, contentEncoding: undefined },
      ]) {
        const { response } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, model, {
          payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: [],
        });

        const head = response['outbound.http.head'];
        if (!head.ok) throw new Error('expected ok outbound.http.head');
        assertEquals(head.value.status, 400);
        assertEquals(getHeader(head.value.headers, 'x-request-id'), expected.traceId);
        // Framing headers pass through untouched; gateway encode-http owns them.
        assertEquals(getHeader(head.value.headers, 'content-length'), expected.contentLength);
        assertEquals(getHeader(head.value.headers, 'content-encoding'), expected.contentEncoding);
        assertEquals(response.response, {
          ok: false,
          error: {
            kind: 'protocol',
            error: {
              type: 'error',
              error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE },
            },
          },
        });
      }
    },
  );
});

test('Copilot plugin returns pre-dial 400 protocol error without token fetch or dial when speed=fast hits a model without an anthropicMessages -fast variant', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  let tokenEndpointHit = false;
  let anthropicMessagesHit = false;

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }]));
      }
      if (url.pathname === '/copilot_internal/v2/token') {
        tokenEndpointHit = true;
        return copilotPreflight(request)!;
      }
      if (url.pathname === '/v1/messages') {
        anthropicMessagesHit = true;
        return sseResponse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [upstreamModel] = await copilotUpstreamPlugin.getModels(copilotUpstream, { fetcher: directFetcher, repo });
      if (!upstreamModel) throw new Error('expected model');
      clearInProcessCopilotTokenCache();
      tokenEndpointHit = false;

      const { response } = await runCopilotPipeline('anthropicMessages', copilotUpstream, repo, upstreamModel, {
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' },
        anthropicBeta: [],
      });

      assertEquals(response['outbound.http.dialStartedAt'], undefined);
      assertEquals(response['outbound.http.head'], { ok: true, value: { status: 400, headers: [] } });
      assertEquals(response.response, {
        ok: false,
        error: {
          kind: 'protocol',
          error: {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: "'claude-haiku-4-5' does not support the `speed` parameter.",
            },
          },
        },
      });
    },
  );

  assertEquals(tokenEndpointHit, false);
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
      if (!model) throw new Error('expected model');
      const { response } = await runCopilotPipeline('openaiImagesEdits', copilotUpstream, repo, model, {
        payload: {
          images: [{
            type: 'upload',
            file: { name: 'in.png', mediaType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4E, 0x47]) },
          }],
          parameters: { prompt: 'make it blue' },
        },
      });
      if (!response.response.ok) throw new Error('expected ok');
      const head = response['outbound.http.head'];
      if (!head.ok) throw new Error('expected ok outbound.http.head');
      assertEquals(head.value.status, 200);
      assertEquals(response.response.value, { created: 1, data: [{ b64_json: 'AAAA' }] });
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
      if (!model) throw new Error('expected model');
      await runCopilotPipeline('openaiChatCompletions', harness.copilotUpstream, harness.repo, model, {
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      });
    },
  );

  const snapshot = readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot;
  assertEquals(snapshot?.data.quotas.premium_interactions?.quota_remaining, 270);
  assertEquals(snapshot?.data.quotas.chat?.unlimited, true);
  assertEquals(snapshot?.data.reset_at, '2026-09-01T00:00:00Z');
});

test('Copilot plugin returns the upstream response when passive quota headers are malformed', async () => {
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
          'x-quota-snapshot-premium_interactions': 'ent=-2&ov=0.0&ovPerm=false&rem=0.0&rst=2026-09-01T00%3A00%3A00Z&totRem=0',
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const [model] = await copilotUpstreamPlugin.getModels(harness.copilotUpstream, { fetcher: directFetcher, repo: harness.repo });
      if (!model) throw new Error('expected model');
      const { response } = await runCopilotPipeline('openaiChatCompletions', harness.copilotUpstream, harness.repo, model, {
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      });
      assertEquals(response.response.ok && isStream(response.response.value), true);
    },
  );

  assertEquals(readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot, null);
});

test('Copilot plugin merges the -fast raw variant and reaches it through service_tier with resolved model', async () => {
  const { copilotUpstream, repo } = await setupCopilotTest();
  const sent: Record<string, unknown>[] = [];
  const resolvedModels: (string | undefined)[] = [];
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
          payload: {
            input: [],
            ...(tier !== undefined ? { service_tier: tier } : {}),
          },
        });
        resolvedModels.push(response.model?.upstreamModelId);
      }
    },
  );

  assertEquals(listed, ['gpt-5.6-sol', 'grok-code-fast']);
  assertEquals(sent.map(body => body.model), ['gpt-5.6-sol', 'gpt-5.6-sol-fast', 'gpt-5.6-sol-fast', 'gpt-5.6-sol']);
  assertEquals(sent.every(body => !('service_tier' in body)), true);
  assertEquals(resolvedModels, [undefined, 'gpt-5.6-sol-fast', 'gpt-5.6-sol-fast', undefined]);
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
      const sysOneRun = await runCopilotPipeline('decision', copilotUpstream, repo, systemOne, {
        payload: parsedSysOne.request,
      });
      if (!sysOneRun.response.response.ok) throw new Error('expected buffered result');
      const sysOneHead = sysOneRun.response['outbound.http.head'];
      if (!sysOneHead.ok) throw new Error('expected ok outbound.http.head');
      assertEquals(sysOneHead.value.status, 200);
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
      const openaiRun = await runCopilotPipeline('decision', copilotUpstream, repo, openaiDec, {
        payload: parsedOpenAI.request,
      });
      if (!openaiRun.response.response.ok) throw new Error('expected buffered result');
      const openaiHead = openaiRun.response['outbound.http.head'];
      if (!openaiHead.ok) throw new Error('expected ok outbound.http.head');
      assertEquals(openaiHead.value.status, 200);
      expect(openaiRun.response.response.value).toMatchObject({
        kind: 'json',
        value: { model: 'gpt-6-luna' },
      });
    },
  );

  assertEquals(sent.map(entry => entry.path), ['/v1/systemone', '/v1/decisions']);
  assertEquals(sent[0]?.body.model, 'microsoft-decision-1');
  assertEquals(sent[1]?.body.model, 'gpt-6-luna-decisions');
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
      if (!model) throw new Error('expected model');
      const { events } = await runCopilotPipeline('openaiChatCompletions', copilotUpstream, repo, model, {
        payload: { messages: [{ role: 'user', content: 'hi' }], n: 2 },
      });
      const last = events.at(-1);
      expect(last?.ok).toBe(false);
      if (last && !last.ok) expect(last.error.kind).toBe('incomplete');
    },
  );
});

test('Copilot token endpoint 429 + Retry-After surfaces as raw OperationError with dialStartedAt and without quota capture or http.capture', async () => {
  const harness = await setupCopilotTest();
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
  const capturedRequests: HttpCaptureRequest[] = [];

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        return new Response('rate limit exceeded', {
          status: 429,
          headers: {
            'retry-after': '17',
            // Even if a proxy/test attaches quota headers to a token-exchange error,
            // passive quota capture MUST NOT run on token-exchange failures.
            'x-quota-snapshot-premium_interactions': 'ent=300&ov=0.0&ovPerm=false&rem=90.0&rst=2026-09-01T00%3A00%3A00Z&totRem=270',
          },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const { response } = await runCopilotPipeline(
        'openaiChatCompletions',
        harness.copilotUpstream,
        harness.repo,
        model,
        { payload: { messages: [{ role: 'user', content: 'hi' }] } },
        { capturedRequests },
      );
      expect(typeof response['outbound.http.dialStartedAt']).toBe('number');
      const head = response['outbound.http.head'];
      if (!head.ok) throw new Error('expected ok outbound.http.head');
      assertEquals(head.value.status, 429);
      assertEquals(getHeader(head.value.headers, 'retry-after'), '17');
      assertEquals(response.response, {
        ok: false,
        error: { kind: 'raw', body: { kind: 'text', text: 'rate limit exceeded' } },
      });
    },
  );

  assertEquals(readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot, null);
  assertEquals(capturedRequests.length, 0);
});
