import { expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../src/auth.ts';
import { emptyKnownModels, mergeKnownModels } from '../src/known-models.ts';
import { readCopilotUpstreamState, type CopilotUpstreamState } from '../src/state.ts';
import { copilotUpstreamPlugin } from '../src/upstream.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry, type Entry } from '@floway-dev/pipeline';
import { createInMemoryImageProcessor, type ImageProcessor } from '@floway-dev/platform';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import {
  assertEquals,
  assertRejects,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  sseResponse,
  stubUpstreamRuntimeRepo,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type FetchInit,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
} from '@floway-dev/upstream';

const entryForUpstreamPipeline = <Op extends UpstreamOperation>(
  op: Op,
  pipeline: UpstreamPipeline<Op>,
): Entry<UpstreamRequestEntry<Op>, UpstreamResponseExit<Op>, UpstreamServices> => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test:dispatch:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: {
      target: {
        request: {},
        response: { needs: upstreamExitSlots<Op>() },
      },
    },
    execute: async (facts, scope) => await scope.into.target(facts),
  });
  return asEntry(space.compose(`test:entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { target: pipeline },
  }));
};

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

interface CopilotTestHarness {
  readonly record: UpstreamRecord;
  readonly repo: UpstreamRuntimeRepo;
  readonly imageProcessor: ImageProcessor;
  readonly setUpstreamState: (state: unknown) => void;
  readonly getCurrentState: () => unknown;
}

const setupCopilotTest = (recordOverrides: Partial<UpstreamRecord> = {}): CopilotTestHarness => {
  let upstream = buildCopilotUpstream(recordOverrides);
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...upstream, version: 1 }),
      saveState: async (_id, mutate) => {
        upstream = { ...upstream, state: mutate(upstream.state, 1) };
      },
    },
  });
  clearInProcessCopilotTokenCache();
  return {
    record: upstream,
    repo,
    imageProcessor: createInMemoryImageProcessor(),
    setUpstreamState: state => { upstream = { ...upstream, state }; },
    getCurrentState: () => upstream.state,
  };
};

const runCopilotOp = async <Op extends UpstreamOperation>(
  op: Op,
  harness: CopilotTestHarness,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
  fetcher: Fetcher,
  options?: {
    readonly consumeStream?: boolean;
    readonly headers?: ReadonlyArray<readonly [string, string]>;
    readonly imageProcessor?: ImageProcessor | undefined;
  },
): Promise<{
  readonly result: UpstreamResponseExit<Op>;
  readonly errors: readonly unknown[];
  readonly streamItems?: readonly unknown[];
}> => {
  const pipeline = copilotUpstreamPlugin.pipelines[op];
  if (!pipeline) throw new Error(`Missing Copilot pipeline for ${op}`);

  const entry = entryForUpstreamPipeline(op, pipeline);
  const testHost = createTestHostScope();
  const services = {
    fetcher: async () => fetcher,
    repo: harness.repo,
    ...((options && 'imageProcessor' in options)
      ? (options.imageProcessor === undefined ? {} : { imageProcessor: options.imageProcessor })
      : { imageProcessor: harness.imageProcessor }),
  };

  const call = testHost.host.run(
    entry,
    {
      'http.headers': options?.headers ?? [],
      upstream: toUpstreamSnapshot(harness.record),
      model,
      payload,
    },
    { services },
  );

  const result = await call;
  let streamItems: readonly unknown[] | undefined;
  if (result.outcome.kind === 'stream') {
    if (options?.consumeStream === true) {
      const collected = await collectManagedStream(testHost.host, result.outcome.stream);
      streamItems = collected.items;
    } else {
      testHost.host.discard(result.outcome.stream);
    }
  }
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  return { result, errors: testHost.errors, ...(streamItems === undefined ? {} : { streamItems }) };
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

const tokenJson = () => jsonResponse({
  token: 'copilot-access-token',
  expires_at: 4_102_444_800,
  refresh_in: 3600,
  endpoints: { api: 'https://api.individual.githubcopilot.com' },
});

const sseEvent = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const sseDone = (): string => 'data: [DONE]\n\n';

const anthropicMessagesSseBody = (): string =>
  sseEvent('message_start', {
    type: 'message_start',
    message: {
      container: null,
      diagnostics: null,
      stop_details: null,
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'claude-opus-4.6-fast',
      stop_reason: null,
      stop_sequence: null,
      usage: {
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        input_tokens: 5,
        output_tokens: 0,
      },
    },
  })
  + sseEvent('message_delta', {
    type: 'message_delta',
    delta: { container: null, stop_details: null, stop_reason: 'end_turn', stop_sequence: null },
    usage: {
      input_tokens: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      output_tokens_details: null,
      server_tool_use: null,
      output_tokens: 7,
    },
  })
  + sseEvent('message_stop', { type: 'message_stop' })
  + sseDone();

const responsesSseBody = (): string =>
  sseEvent('response.completed', {
    type: 'response.completed',
    response: {
      id: 'resp_1',
      object: 'response',
      model: 'gpt-resp',
      status: 'completed',
      output: [],
      incomplete_details: null,
      error: null,
    },
  });

const readRequestJson = (init?: FetchInit): Record<string, unknown> => {
  const raw = init?.body;
  if (raw instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>;
  throw new Error('Expected JSON request body');
};

test('Copilot plugin exposes the highest-priority non-Claude endpoint', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{
        id: 'gpt-dual',
        supported_endpoints: ['/responses', '/chat/completions', '/v1/messages'],
      }]));
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const models = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });

  assertEquals(models.map(model => model.id), ['gpt-dual']);
  assertEquals(models[0].endpoints, { openaiResponses: {} });
});

test('Copilot plugin owns the claude-* Anthropic Messages capability workaround', async () => {
  const harness = setupCopilotTest();
  let upstreamBody: Record<string, unknown> | undefined;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'claude-haiku-chat-listed', supported_endpoints: ['/chat/completions'] }]));
    }
    if (pathname === '/v1/messages') {
      upstreamBody = readRequestJson(init);
      return sseResponse(anthropicMessagesSseBody());
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  assertEquals(model.id, 'claude-haiku-chat-listed');
  assertEquals(model.endpoints, { anthropicMessages: {} });

  const { result } = await runCopilotOp(
    'anthropicMessages',
    harness,
    model,
    { body: { model: model.id, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }, anthropicBeta: [] },
    fetcher,
  );
  assertEquals(result.outcome.kind, 'stream');
  assertEquals(upstreamBody?.model, 'claude-haiku-chat-listed');
  assertEquals('usageModelKey' in result, false);
});

test('Copilot plugin selects raw variants that support the target endpoint', async () => {
  const harness = setupCopilotTest();
  let openaiResponsesBody: Record<string, unknown> | undefined;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'claude-opus-4.7', supported_endpoints: ['/responses'], reasoningEfforts: ['medium'] },
        { id: 'claude-opus-4.7-xhigh', supported_endpoints: ['/v1/messages'], reasoningEfforts: ['xhigh'] },
      ]));
    }
    if (pathname === '/responses') {
      openaiResponsesBody = readRequestJson(init);
      return sseResponse(responsesSseBody());
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  await runCopilotOp(
    'openaiResponses',
    harness,
    model,
    {
      model: model.id,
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
    fetcher,
  );

  assertEquals(openaiResponsesBody?.model, 'claude-opus-4.7');
});

test('Copilot openaiResponsesCompact runs shaping, headers, trigger, compaction synthesis, and item-id membrane', async () => {
  const harness = setupCopilotTest();
  let openaiResponsesBody: Record<string, unknown> | undefined;
  let visionHeader: string | null = null;
  let initiatorHeader: string | null = null;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-resp', supported_endpoints: ['/responses'] }]));
    }
    if (pathname === '/responses') {
      openaiResponsesBody = readRequestJson(init);
      const headers = new Headers(init?.headers);
      visionHeader = headers.get('copilot-vision-request');
      initiatorHeader = headers.get('x-initiator');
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
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'openaiResponsesCompact',
    harness,
    model,
    {
      model: model.id,
      store: false,
      service_tier: 'priority',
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
    },
    fetcher,
  );

  if (result.outcome.kind !== 'result') throw new Error('expected result outcome');
  assertEquals(result.outcome.value.object, 'response.compaction');
  const compactionItem = result.outcome.value.output.at(-1);
  expect(compactionItem && 'id' in compactionItem ? compactionItem.id : undefined).toMatch(/^cmp_[0-9a-f]{32}$/);

  if (!openaiResponsesBody) throw new Error('expected /responses to be hit');
  assertEquals('store' in openaiResponsesBody, false);
  assertEquals('service_tier' in openaiResponsesBody, false);
  const wireInput = openaiResponsesBody.input as Array<{ type: string }>;
  assertEquals(wireInput[0]?.type, 'additional_tools');
  assertEquals(wireInput.at(-1)?.type, 'compaction_trigger');
  assertEquals(visionHeader, 'true');
  assertEquals(initiatorHeader, 'user');
});

test('Copilot openaiResponsesCompact turns missing compaction output item into an ordinary 502 error instead of panicking', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-resp', supported_endpoints: ['/responses'] }]));
    }
    if (pathname === '/responses') {
      return jsonResponse({
        id: 'resp_test',
        object: 'response',
        model: 'gpt-resp',
        status: 'completed',
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [] }],
        incomplete_details: null,
        error: null,
      });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'openaiResponsesCompact',
    harness,
    model,
    { model: model.id, input: [{ type: 'message', role: 'user', content: 'compact' }] },
    fetcher,
  );

  expect(result.outcome.kind).toBe('error');
  if (result.outcome.kind !== 'error') throw new Error('expected error');
  expect(result.outcome.error.source).toBe('upstream');
  expect(result.outcome.error.status).toBe(502);
  expect('usageModelKey' in result).toBe(false);
});

test.each([
  ['malformed output element [null, compaction]', {
    id: 'resp_test',
    object: 'response',
    output: [null, { type: 'compaction', id: 'cmp_raw', encrypted_content: 'blob' }],
  }],
  ['missing id', {
    object: 'response',
    output: [{ type: 'compaction', id: 'cmp_raw', encrypted_content: 'blob' }],
  }],
  ['non-object usage', {
    id: 'resp_test',
    object: 'response',
    output: [{ type: 'compaction', id: 'cmp_raw', encrypted_content: 'blob' }],
    usage: 'invalid',
  }],
])('Copilot openaiResponsesCompact turns %s into an ordinary 502 error instead of panicking', async (_label, body) => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-resp', supported_endpoints: ['/responses'] }]));
    }
    if (pathname === '/responses') return jsonResponse(body);
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result, errors } = await runCopilotOp(
    'openaiResponsesCompact',
    harness,
    model,
    { model: model.id, input: [{ type: 'message', role: 'user', content: 'compact' }] },
    fetcher,
  );

  expect(errors).toEqual([]);
  expect(result.outcome.kind).toBe('error');
  if (result.outcome.kind !== 'error') throw new Error('expected error');
  expect(result.outcome.error.source).toBe('upstream');
  expect(result.outcome.error.status).toBe(502);
  expect('usageModelKey' in result).toBe(false);
});

test('Copilot openaiResponsesCompact normalizes JSON.rawJSON numeric created_at and usage fields to JS numbers', async () => {
  const harness = setupCopilotTest();
  const rawBody = JSON.stringify({
    id: 'resp_num',
    object: 'response',
    created_at: 1_770_000_000,
    output: [{ type: 'compaction', id: 'cmp_raw', encrypted_content: 'blob' }],
    usage: {
      input_tokens: 120,
      output_tokens: 30,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens_details: { reasoning_tokens: 10 },
    },
  });
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-resp', supported_endpoints: ['/responses'] }]));
    }
    if (pathname === '/responses') {
      return new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'openaiResponsesCompact',
    harness,
    model,
    { model: model.id, input: [{ type: 'message', role: 'user', content: 'compact' }] },
    fetcher,
  );

  expect(result.outcome.kind).toBe('result');
  if (result.outcome.kind !== 'result') throw new Error('expected result');
  expect(typeof result.outcome.value.created_at).toBe('number');
  expect(result.outcome.value.created_at).toBe(1_770_000_000);
  expect(typeof result.outcome.value.usage?.input_tokens).toBe('number');
  expect(result.outcome.value.usage?.input_tokens).toBe(120);
  expect(result.outcome.value.usage?.output_tokens).toBe(30);
  expect(result.outcome.value.usage?.total_tokens).toBe(150);
  expect(result.outcome.value.usage?.input_tokens_details?.cached_tokens).toBe(40);
  expect(result.outcome.value.usage?.output_tokens_details?.reasoning_tokens).toBe(10);
});

test('per-model provider default beats operator upstream override — Claude < 4.8 keeps the system rewrite even when the upstream flag is off', async () => {
  const harness = setupCopilotTest({
    flagOverrides: { 'rewrite-mid-conv-system-to-user': false },
  });
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'claude-opus-4.6', supported_endpoints: ['/chat/completions'] },
        { id: 'claude-opus-4.8', supported_endpoints: ['/chat/completions'] },
        { id: 'gpt-test', supported_endpoints: ['/chat/completions'] },
      ]));
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const models = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const claude46 = models.find(m => m.id === 'claude-opus-4-6');
  const claude48 = models.find(m => m.id === 'claude-opus-4-8');
  const gpt = models.find(m => m.id === 'gpt-test');
  if (!claude46 || !claude48 || !gpt) throw new Error('expected all three models in the emitted catalog');

  assertEquals(claude46.enabledFlags.includes('rewrite-mid-conv-system-to-user'), true);
  assertEquals(claude48.enabledFlags.includes('rewrite-mid-conv-system-to-user'), false);
  assertEquals(gpt.enabledFlags.includes('rewrite-mid-conv-system-to-user'), false);
});

test('Copilot plugin forces stream=true for streaming endpoints and leaves count-tokens/embeddings alone', async () => {
  const harness = setupCopilotTest();
  const bodies: Record<string, Record<string, unknown>> = {};
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'gpt-chat', supported_endpoints: ['/chat/completions'] },
        { id: 'gpt-resp', supported_endpoints: ['/responses'] },
        { id: 'claude-msg', supported_endpoints: ['/v1/messages'] },
        { id: 'emb-mini', supported_endpoints: ['/embeddings'] },
      ]));
    }
    bodies[pathname] = readRequestJson(init);
    if (pathname === '/chat/completions') return sseResponse('data: [DONE]\n\n');
    if (pathname === '/responses') return sseResponse(responsesSseBody());
    if (pathname === '/v1/messages') return sseResponse(anthropicMessagesSseBody());
    if (pathname === '/v1/messages/count_tokens') return jsonResponse({ input_tokens: 1 });
    if (pathname === '/embeddings') return jsonResponse({ object: 'list', data: [], model: 'emb-mini' });
    throw new Error(`Unhandled fetch ${url}`);
  };

  const models = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const byId = new Map(models.map(model => [model.id, model]));

  await runCopilotOp('openaiChatCompletions', harness, byId.get('gpt-chat')!, { model: 'gpt-chat', messages: [{ role: 'user', content: 'hi' }] }, fetcher);
  await runCopilotOp('openaiResponses', harness, byId.get('gpt-resp')!, { model: 'gpt-resp', input: [] }, fetcher);
  await runCopilotOp('anthropicMessages', harness, byId.get('claude-msg')!, { body: { model: 'claude-msg', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] }, fetcher);
  await runCopilotOp('anthropicMessagesCountTokens', harness, byId.get('claude-msg')!, { body: { model: 'claude-msg', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] }, fetcher);
  await runCopilotOp('openaiEmbeddings', harness, byId.get('emb-mini')!, { model: 'emb-mini', input: 'hi' }, fetcher);

  assertEquals(bodies['/chat/completions'].stream, true);
  assertEquals(bodies['/responses'].stream, true);
  assertEquals(bodies['/v1/messages'].stream, true);
  assertEquals('stream' in bodies['/v1/messages/count_tokens'], false);
  assertEquals('stream' in bodies['/embeddings'], false);
  assertEquals(bodies['/embeddings'].input, ['hi']);
});

test('Copilot plugin merges known-models into the row as it stands after the fetch, not into the pre-fetch snapshot', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      const current = readCopilotUpstreamState(harness.getCurrentState());
      harness.setUpstreamState({
        ...current,
        quotaSnapshot: { fetchedAt: 1, data: { observed_at: '2026-08-01T00:00:00.000Z', reset_at: null, quotas: {} } },
      } satisfies CopilotUpstreamState);
      return jsonResponse({ object: 'list', data: [{ id: 'm1', supported_endpoints: ['/v1/messages'] }] });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });

  const final = readCopilotUpstreamState(harness.getCurrentState());
  if (!final.knownModels) throw new Error('expected knownModels to be persisted');
  assertEquals(Object.keys(final.knownModels.models), ['m1']);
  if (!final.copilotToken) throw new Error('expected the minted token to survive the known-models write');
  assertEquals(final.quotaSnapshot?.fetchedAt, 1);
});

test('Copilot plugin throws when the upstream fetch fails — no in-provider fallback to stored projection', async () => {
  const harness = setupCopilotTest();
  const seeded = mergeKnownModels(
    emptyKnownModels(),
    { object: 'list', data: [{ id: 'm-prior', name: 'm-prior', version: '1', supported_endpoints: ['/v1/messages'], capabilities: { type: 'chat', limits: {} } }] },
    Date.now(),
  );
  harness.setUpstreamState({ knownModels: seeded, copilotToken: null });

  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') return new Response('unavailable', { status: 503 });
    throw new Error(`Unhandled fetch ${url}`);
  };

  await assertRejects(() => copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo }));
});

test('Copilot consumes Anthropic Messages beta intent before serializing its supported wire subset, and omits usageModelKey on count_tokens', async () => {
  const harness = setupCopilotTest();
  let upstreamModel: unknown;
  let upstreamBeta: string | null = null;
  const betaIntent = ['context-1m-2025-08-07', 'advanced-tool-use-2025-11-20', 'unknown-beta'];

  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'claude-opus-4.6', supported_endpoints: ['/v1/messages'], maxContextWindowTokens: 200_000 },
        { id: 'claude-opus-4.6-1m', supported_endpoints: ['/v1/messages'], maxContextWindowTokens: 1_000_000 },
      ]));
    }
    if (pathname === '/v1/messages') {
      upstreamModel = readRequestJson(init).model;
      upstreamBeta = new Headers(init?.headers).get('anthropic-beta');
      return sseResponse(anthropicMessagesSseBody());
    }
    if (pathname === '/v1/messages/count_tokens') {
      return jsonResponse({ input_tokens: 42 });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'anthropicMessages',
    harness,
    model,
    { body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: betaIntent },
    fetcher,
  );
  assertEquals(result.usageModelKey, 'claude-opus-4.6-1m');
  assertEquals(upstreamModel, 'claude-opus-4.6-1m');
  assertEquals(upstreamBeta, 'advanced-tool-use-2025-11-20');

  const countTokens = await runCopilotOp(
    'anthropicMessagesCountTokens',
    harness,
    model,
    { body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: betaIntent },
    fetcher,
  );
  assertEquals(countTokens.result.outcome.kind, 'result');
  assertEquals('usageModelKey' in countTokens.result, false);
});

test('Copilot routes speed=fast to the -fast raw variant, stamps usage.speed on message_start, and emits usageModelKey', async () => {
  const harness = setupCopilotTest();
  let upstreamBody: Record<string, unknown> | undefined;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'claude-opus-4.6', display_name: 'Claude Opus 4.6', supported_endpoints: ['/v1/messages'] },
        { id: 'claude-opus-4.6-fast', display_name: 'Claude Opus 4.6 (fast)', supported_endpoints: ['/v1/messages'] },
      ]));
    }
    if (pathname === '/v1/messages') {
      upstreamBody = readRequestJson(init);
      return sseResponse(anthropicMessagesSseBody());
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  assertEquals(model.id, 'claude-opus-4-6');

  const { result, streamItems } = await runCopilotOp(
    'anthropicMessages',
    harness,
    model,
    { body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' }, anthropicBeta: [] },
    fetcher,
    { consumeStream: true },
  );

  assertEquals(result.outcome.kind, 'stream');
  assertEquals(result.usageModelKey, 'claude-opus-4.6-fast');
  assertEquals(upstreamBody?.model, 'claude-opus-4.6-fast');
  assertEquals(upstreamBody !== undefined && 'speed' in upstreamBody, false);

  const events = streamItems as Array<{ type: string; message?: { usage: Record<string, unknown> }; usage?: Record<string, unknown> }>;
  const messageStart = events.find(e => e.type === 'message_start');
  assertEquals(messageStart?.message?.usage.speed, 'fast');
  const messageDelta = events.find(e => e.type === 'message_delta');
  assertEquals(messageDelta?.usage !== undefined && 'speed' in messageDelta.usage, false);
});

test('Copilot rewrites upstream context-window failures and omits usageModelKey on error outcomes', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }]));
    }
    if (pathname === '/v1/messages') {
      return new Response('Request body is too large for model context window', { status: 413 });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'anthropicMessages',
    harness,
    model,
    { body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
    fetcher,
  );

  if (result.outcome.kind !== 'error') throw new Error('expected rewritten context-window error');
  assertEquals(result.outcome.error.status, 400);
  assertEquals(result.outcome.error.headers !== undefined ? getHeader(result.outcome.error.headers, 'content-type') : undefined, 'application/json');
  assertEquals(result.outcome.error.body, {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: PROMPT_TOO_LONG_MESSAGE,
    },
  });
  assertEquals('usageModelKey' in result, false);
});

test('Copilot returns local 400 invalid_request_error when speed=fast hits a model without a -fast variant without calling upstream', async () => {
  const harness = setupCopilotTest();
  let anthropicMessagesHit = false;
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }]));
    }
    if (pathname === '/v1/messages') {
      anthropicMessagesHit = true;
      return sseResponse(anthropicMessagesSseBody());
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'anthropicMessages',
    harness,
    model,
    { body: { model: model.id, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], speed: 'fast' }, anthropicBeta: [] },
    fetcher,
  );

  assertEquals(anthropicMessagesHit, false);
  assertEquals(result.http, null);
  assertEquals('usageModelKey' in result, false);
  if (result.outcome.kind !== 'error') throw new Error('expected error outcome');
  assertEquals(result.outcome.error.source, 'local');
  assertEquals(result.outcome.error.status, 400);
  assertEquals(result.outcome.error.body, {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: "'claude-haiku-4-5' does not support the `speed` parameter.",
    },
  });
});

test('Copilot image edits keeps multipart uploads free of a JSON content-type', async () => {
  const harness = setupCopilotTest();
  let captured: { path: string; contentType: string | null; body: string } | undefined;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{
        id: 'gpt-image-2.5-flare',
        capabilitiesType: 'image',
        supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
      }]));
    }
    const rawBody = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? '');
    captured = {
      path: pathname,
      contentType: new Headers(init?.headers).get('content-type'),
      body: rawBody,
    };
    return jsonResponse({ created: 1, data: [{ b64_json: 'AAAA' }] });
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'openaiImagesEdits',
    harness,
    model,
    {
      images: [{ type: 'upload', file: { name: 'in.png', mediaType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4E, 0x47]) } }],
      parameters: { prompt: 'make it blue' },
    },
    fetcher,
  );

  assertEquals(result.outcome.kind, 'result');
  assertEquals(result.http?.status, 200);
  assertEquals(captured?.path, '/v1/images/edits');
  assertEquals(captured?.contentType?.startsWith('multipart/form-data; boundary='), true);
  assertEquals(captured?.body.includes('name="image"'), true);
  assertEquals(captured?.body.includes('name="prompt"'), true);
});

test('Copilot persists the quota snapshot a data-plane response carries via detached worker', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }]));
    }
    if (pathname === '/chat/completions') {
      return sseResponse('data: [DONE]\n\n', 200, {
        'x-quota-snapshot-chat': 'ent=-1&ov=0.0&ovPerm=false&rem=100.0&rst=2026-09-01T00%3A00%3A00Z&totRem=-1',
        'x-quota-snapshot-premium_interactions': 'ent=300&ov=0.0&ovPerm=false&rem=90.0&rst=2026-09-01T00%3A00%3A00Z&totRem=270',
      });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { errors } = await runCopilotOp(
    'openaiChatCompletions',
    harness,
    model,
    { model: model.id, messages: [{ role: 'user', content: 'hi' }] },
    fetcher,
  );

  assertEquals(errors, []);
  const snapshot = readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot;
  assertEquals(snapshot?.data.quotas.premium_interactions.quota_remaining, 270);
  assertEquals(snapshot?.data.quotas.chat.unlimited, true);
  assertEquals(snapshot?.data.reset_at, '2026-09-01T00:00:00Z');
});

test('Copilot returns the upstream response when passive quota headers are malformed', async () => {
  const harness = setupCopilotTest();
  const fetcher: Fetcher = async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{ id: 'gpt-chat', supported_endpoints: ['/chat/completions'] }]));
    }
    if (pathname === '/chat/completions') {
      return sseResponse('data: [DONE]\n\n', 200, {
        'x-quota-snapshot-premium_interactions': 'ent=-2&ov=0.0&ovPerm=false&rem=0.0&rst=2026-09-01T00%3A00%3A00Z&totRem=0',
      });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result, errors } = await runCopilotOp(
    'openaiChatCompletions',
    harness,
    model,
    { model: model.id, messages: [{ role: 'user', content: 'hi' }] },
    fetcher,
  );

  assertEquals(result.outcome.kind, 'stream');
  assertEquals(errors, []);
  assertEquals(readCopilotUpstreamState(harness.getCurrentState()).quotaSnapshot, null);
});

test('Copilot merges the -fast raw variant, reaches it through service_tier, and emits usageModelKey only when remapped', async () => {
  const harness = setupCopilotTest();
  const sent: Record<string, unknown>[] = [];
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'gpt-5.6-sol', supported_endpoints: ['/responses'] },
        { id: 'gpt-5.6-sol-fast', supported_endpoints: ['/responses'] },
        { id: 'grok-code-fast', supported_endpoints: ['/responses'] },
      ]));
    }
    if (pathname === '/responses') {
      sent.push(readRequestJson(init));
      return sseResponse(responsesSseBody());
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const models = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  assertEquals(models.map(m => m.id), ['gpt-5.6-sol', 'grok-code-fast']);
  const sol = models.find(m => m.id === 'gpt-5.6-sol')!;

  const base = await runCopilotOp('openaiResponses', harness, sol, { model: sol.id, input: [] }, fetcher);
  const priority = await runCopilotOp('openaiResponses', harness, sol, { model: sol.id, input: [], service_tier: 'priority' }, fetcher);
  const fast = await runCopilotOp('openaiResponses', harness, sol, { model: sol.id, input: [], service_tier: 'fast' }, fetcher);
  const flex = await runCopilotOp('openaiResponses', harness, sol, { model: sol.id, input: [], service_tier: 'flex' }, fetcher);

  assertEquals(sent.map(body => body.model), ['gpt-5.6-sol', 'gpt-5.6-sol-fast', 'gpt-5.6-sol-fast', 'gpt-5.6-sol']);
  assertEquals(sent.every(body => !('service_tier' in body)), true);
  assertEquals('usageModelKey' in base.result, false);
  assertEquals(priority.result.usageModelKey, 'gpt-5.6-sol-fast');
  assertEquals(fast.result.usageModelKey, 'gpt-5.6-sol-fast');
  assertEquals('usageModelKey' in flex.result, false);
});

test('Copilot derives decision endpoints and forwards System One and OpenAI Decisions bodies', async () => {
  const harness = setupCopilotTest();
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([
        { id: 'microsoft-decision-1', supported_endpoints: ['/v1/systemone'] },
        { id: 'gpt-6-luna-decisions', capabilitiesType: 'decisions', supported_endpoints: ['/v1/decisions'] },
      ]));
    }
    if (pathname === '/v1/systemone') {
      sent.push({ path: pathname, body: readRequestJson(init) });
      return jsonResponse({
        model: 'microsoft-decision-1',
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.99, probabilities: { engineering: 0.99, billing: 0.01 } } },
        usage: { input_tokens: 56, output_tokens: 1 },
      });
    }
    if (pathname === '/v1/decisions') {
      sent.push({ path: pathname, body: readRequestJson(init) });
      return jsonResponse({
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'p', probability: 1 }],
        usage: { input_tokens: 158, output_tokens: 0 },
      });
    }
    throw new Error(`Unhandled fetch ${url}`);
  };

  const models = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const sysOne = models.find(m => m.id === 'microsoft-decision-1')!;
  const openaiDec = models.find(m => m.id === 'gpt-6-luna-decisions')!;

  assertEquals(sysOne.kind, 'decision');
  assertEquals(sysOne.endpoints, { decision: {} });
  assertEquals(sysOne.decisionTarget, { protocol: 'typesafe-systemone' });
  assertEquals(openaiDec.decisionTarget, { protocol: 'openai-decisions' });

  const parsedSysOne = parseDecisionRequest('typesafe-systemone', {
    model: 'microsoft-decision-1',
    state: 'The API returns 500 on every call.',
    questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
  });
  const sysOneRes = await runCopilotOp('decision', harness, sysOne, parsedSysOne.request, fetcher);
  assertEquals(sysOneRes.result.outcome.kind, 'result');
  assertEquals(sysOneRes.result.http?.status, 200);

  const parsedOpenAI = parseDecisionRequest('openai-decisions', {
    model: 'gpt-6-luna-decisions',
    input: 'The API returns 500 on every call.',
    questions: [{ type: 'predicate', name: 'p', instructions: 'Is this a bug?' }],
  });
  const openaiRes = await runCopilotOp('decision', harness, openaiDec, parsedOpenAI.request, fetcher);
  assertEquals(openaiRes.result.outcome.kind, 'result');
  assertEquals(openaiRes.result.http?.status, 200);

  assertEquals(sent[0].path, '/v1/systemone');
  assertEquals(sent[0].body.model, 'microsoft-decision-1');
  assertEquals(sent[0].body.state, 'The API returns 500 on every call.');
  assertEquals(sent[1].path, '/v1/decisions');
  assertEquals(sent[1].body.model, 'gpt-6-luna-decisions');
  assertEquals(sent[1].body.input, 'The API returns 500 on every call.');
});

test('Copilot openaiImagesGenerations sends JSON body to /v1/images/generations', async () => {
  const harness = setupCopilotTest();
  let capturedPath = '';
  let capturedBody: Record<string, unknown> | undefined;
  const fetcher: Fetcher = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/copilot_internal/v2/token') return tokenJson();
    if (pathname === '/models') {
      return jsonResponse(copilotModels([{
        id: 'gpt-image-2.5-flare',
        capabilitiesType: 'image',
        supported_endpoints: ['/v1/images/generations'],
      }]));
    }
    capturedPath = pathname;
    capturedBody = readRequestJson(init);
    return jsonResponse({ created: 1, data: [{ b64_json: 'AAAA' }] });
  };

  const [model] = await copilotUpstreamPlugin.getModels(harness.record, { fetcher, repo: harness.repo });
  const { result } = await runCopilotOp(
    'openaiImagesGenerations',
    harness,
    model,
    { model: model.id, prompt: 'a mountain sunrise' },
    fetcher,
  );

  assertEquals(result.outcome.kind, 'result');
  assertEquals(capturedPath, '/v1/images/generations');
  assertEquals(capturedBody?.model, 'gpt-image-2.5-flare');
  assertEquals(capturedBody?.prompt, 'a mountain sunrise');
});
