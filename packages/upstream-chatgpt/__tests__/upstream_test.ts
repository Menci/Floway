import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from './upstream-state-repo.ts';
import { ensureChatGPTAccessToken } from '../src/access-token.ts';
import {
  CHATGPT_CLI_VERSION,
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../src/constants.ts';
import * as modelsModule from '../src/models.ts';
import { chatgptOpenAIResponsesAuthorizeStage } from '../src/pipelines/chat/openai-responses/pipeline.ts';
import { parseResponsesStage } from '../src/pipelines/chat/openai-responses/stages/parse-responses.ts';
import { createObserveQuotaStage } from '../src/pipelines/common/stages/observe-quota.ts';
import * as responsesLite from '../src/responses-lite.ts';
import type {
  ChatGPTAccessTokenEntry,
  ChatGPTAccountCredential,
  ChatGPTQuotaSnapshotEntryMap,
  ChatGPTUpstreamState,
} from '../src/state.ts';
import { chatgptUpstreamPlugin } from '../src/upstream.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact, type HttpTransportResult } from '@floway-dev/http';
import { asEntry, required, type Entry } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionItemEx,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  readJsonRequest,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  testFetcher,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
  type TestHostScope,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamFetcherOptions,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstreamId = 'up_chatgpt';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const freshAccessToken: ChatGPTAccessTokenEntry = {
  token: 'at_kv',
  expiresAt: farFutureMs,
  refreshedAt: '2026-06-01T00:00:00.000Z',
};

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: freshAccessToken,
  quotaSnapshot: null,
};

const makeRecord = (
  state: ChatGPTUpstreamState,
  overrides: Partial<UpstreamRecord> = {},
): UpstreamRecord => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT Plus',
  enabled: true,
  usageRefreshIntervalMinutes: 15,
  sortOrder: 0,
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const makeSnapshot = (record: UpstreamRecord): UpstreamSnapshot => stubUpstreamSnapshot({
  id: record.id,
  kind: 'chatgpt',
  name: record.name,
  enabled: record.enabled,
  usageRefreshIntervalMinutes: record.usageRefreshIntervalMinutes,
  config: record.config,
  proxyFallbackList: record.proxyFallbackList,
});

const model = stubUpstreamModel({ id: 'gpt-5.4', display_name: 'gpt-5.4', endpoints: { openaiResponses: {} } });
const liteModel = stubUpstreamModel({ id: 'future-lite-model', endpoints: { openaiResponses: {} }, upstreamData: { useResponsesLite: true } });
const imageModel = stubUpstreamModel({ id: 'gpt-image-2', display_name: 'GPT-Image-2', kind: 'image', endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} } });

const sseResponse = (status = 200): Response => new Response(
  new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r","object":"response","model":"gpt-5.4","status":"in_progress","output":[],"incomplete_details":null,"error":null}}\n\n'));
      controller.enqueue(enc.encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","object":"response","model":"gpt-5.4","status":"completed","output":[],"incomplete_details":null,"error":null}}\n\n'));
      controller.close();
    },
  }),
  {
    status,
    headers: new Headers({
      'content-type': 'text/event-stream',
      'x-codex-active-limit': 'premium',
      'x-codex-plan-type': 'plus',
      'x-codex-primary-used-percent': '42',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '18000',
    }),
  },
);

const sseEventsResponse = (events: Record<string, unknown>[], extraHeaders: Record<string, string> = {}): Response => new Response(
  `${events.map(event => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
  {
    headers: {
      'content-type': 'text/event-stream',
      [CHATGPT_RESPONSES_LITE_HEADER]: 'true',
      'x-upstream-custom': 'retained',
      ...extraHeaders,
    },
  },
);

const compactJsonResponse = (): Response => new Response(JSON.stringify({
  id: 'resp_x',
  object: 'response.compaction',
  model: 'gpt-5.4',
  status: 'completed',
  output: [{ id: 'cmp_x', type: 'compaction', encrypted_content: 'FULL_BLOB' }],
  usage: { input_tokens: 550, output_tokens: 167, total_tokens: 717 },
}), {
  status: 200,
  headers: new Headers({
    'content-type': 'application/json',
    'x-codex-primary-used-percent': '42',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-after-seconds': '18000',
  }),
});

const modelsResponse = (): Response => new Response(JSON.stringify({
  models: [
    { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', context_window: 272000, max_context_window: 1000000, use_responses_lite: false },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272000, max_context_window: 1000000, use_responses_lite: true },
  ],
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

const errorJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: new Headers({ 'content-type': 'application/json', ...extraHeaders }) });

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc',
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

const oauthTokenResponse = (overrides: Partial<{ access_token: string; refresh_token: string; expires_in: number; planType: string }> = {}): Response => new Response(JSON.stringify({
  access_token: overrides.access_token ?? 'at_minted',
  refresh_token: overrides.refresh_token ?? 'rt_v2',
  id_token: idToken(overrides.planType ?? 'plus'),
  expires_in: overrides.expires_in ?? 3600,
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

let currentRecord: UpstreamRecord;
let upstreamsRepo: UpstreamStateRepoStub;
let recordUpstreamMetric: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['recordUpstreamMetric']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const seedAccount = (overrides: Partial<ChatGPTAccountCredential>, recordOverrides: Partial<UpstreamRecord> = {}): void => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount, ...overrides }] }, recordOverrides);
};

const readStoredAccount = (): ChatGPTAccountCredential =>
  (currentRecord.state as ChatGPTUpstreamState).accounts[0];

const readQuotaEntry = (): ChatGPTQuotaSnapshotEntryMap | null =>
  readStoredAccount().quotaSnapshot;

const entryForUpstreamPipeline = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op>,
): Entry<UpstreamRequestEntry<Op>, UpstreamResponseExit<Op>, UpstreamServices> => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test:enter:${pipeline.name}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: {
      target: {
        request: { provides: upstreamEntrySlots<Op>() },
        response: {
          needs: upstreamExitSlots<Op>(),
          provides: upstreamExitSlots<Op>(),
        },
      },
    },
    execute: async (facts, scope) => await scope.into.target(facts),
  });
  return asEntry(space.compose(`test:entry:${pipeline.name}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { target: pipeline },
  }));
};

const runChatGPTPipeline = async <Op extends UpstreamOperation>(
  op: Op,
  options: {
    readonly payload: UpstreamPayload<Op>;
    readonly model?: typeof model;
    readonly headers?: HttpHeaders;
    readonly record?: UpstreamRecord;
    readonly harness?: TestHostScope;
    readonly fetcher?: (upstream: UpstreamSnapshot, opts?: UpstreamFetcherOptions) => Promise<Fetcher>;
  },
) => {
  const pipeline = chatgptUpstreamPlugin.pipelines[op];
  if (pipeline === undefined) {
    throw new Error(`ChatGPT plugin does not expose pipeline for ${op}`);
  }
  const harness = options.harness ?? createTestHostScope();
  const record = options.record ?? currentRecord;
  const services: UpstreamServices = stubUpstreamServices({
    repo: runtimeRepo,
    fetcher: options.fetcher ?? (async () => testFetcher),
  });
  const call = harness.host.run(
    entryForUpstreamPipeline(pipeline),
    {
      'http.headers': options.headers ?? [],
      upstream: makeSnapshot(record),
      model: options.model ?? model,
      payload: options.payload,
    },
    { services },
  );
  const answer = await call;
  let collected;
  if (answer.outcome.kind === 'stream') {
    collected = await collectManagedStream(harness.host, answer.outcome.stream);
  }
  harness.host.discard(call);
  harness.host.close();
  await harness.settle();
  return { harness, answer, collected };
};

beforeEach(() => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
  upstreamsRepo = createUpstreamStateRepoStub(() => currentRecord, state => {
    currentRecord = { ...currentRecord, state: state as ChatGPTUpstreamState };
  });
  recordUpstreamMetric = vi.fn(async () => {});
  runtimeRepo = { upstreams: upstreamsRepo, recordUpstreamMetric };
});

afterEach(() => vi.restoreAllMocks());

describe('chatgptUpstreamPlugin control plane', () => {
  test('getModels uses cached access token when fresh and surfaces every catalog entry', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(modelsResponse());
    const models = await chatgptUpstreamPlugin.getModels(currentRecord, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    expect(models[0]!.endpoints).toEqual({ openaiResponses: {} });
    expect(models[0]!.upstreamData).toEqual({ contextWindow: 272000, useResponsesLite: false });
    expect(models[1]!.upstreamData).toEqual({ contextWindow: 272000, useResponsesLite: true });
    expect(models[2]).toMatchObject({ kind: 'image', endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} } });
  });

  test('getModels mints an access token when none is cached, persists rotated refresh_token + accessToken, then fetches catalog', async () => {
    seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input as Request).url);
      if (url.includes('/oauth/token')) return oauthTokenResponse();
      if (url.includes('/codex/models')) return modelsResponse();
      throw new Error(`unexpected fetch ${url}`);
    });
    const models = await chatgptUpstreamPlugin.getModels(currentRecord, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    const urls = fetchSpy.mock.calls.map(c => typeof c[0] === 'string' ? c[0] : (c[0] as URL | Request).toString());
    expect(urls.some(u => u.includes('/oauth/token'))).toBe(true);
    expect(urls.some(u => u.includes('/codex/models'))).toBe(true);
    expect(readStoredAccount().refresh_token).toBe('rt_v2');
    expect(readStoredAccount().accessToken?.token).toBe('at_minted');
  });

  test('getModels uses the refreshed access-token plan over import-time config', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => modelsResponse());
    seedAccount({ accessToken: { ...freshAccessToken, planType: 'free' } });
    const downgraded = await chatgptUpstreamPlugin.getModels(currentRecord, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(downgraded.map(m => m.id)).not.toContain('gpt-image-2');

    const importedFree = makeRecord(
      { accounts: [{ ...activeAccount, accessToken: { ...freshAccessToken, planType: 'plus' } }] },
      { config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'free' }] } },
    );
    currentRecord = importedFree;
    const upgraded = await chatgptUpstreamPlugin.getModels(importedFree, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(upgraded.map(m => m.id)).toContain('gpt-image-2');
  });

  test('runScheduledTask probes /wham/usage and persists quota via explicit repo', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      plan_type: 'plus',
      rate_limit: {
        primary_window: {
          used_percent: 33,
          limit_window_seconds: 18_000,
          reset_at: Math.floor(Date.parse('2026-06-05T05:00:00.000Z') / 1000),
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await chatgptUpstreamPlugin.runScheduledTask!(currentRecord, {
      repo: runtimeRepo,
      fetcher: async () => directFetcher,
    });

    expect(readQuotaEntry()?.codex?.data.primary_used_percent).toBe(33);
    expect(recordUpstreamMetric).toHaveBeenCalledWith(
      upstreamId,
      'quota.window.used_percent',
      { limit: 'codex', window_seconds: 18_000 },
      33,
      expect.any(Number),
    );
  });
});

describe('chatgpt openaiResponses pipeline', () => {
  test('refuses non-active state with local 503 and http: null', async () => {
    seedAccount({ state: 'session_terminated' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 503 },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.errors).toEqual([]);
  });

  test('preserves developer messages, injects default instructions, and strips unsupported fields on the Codex wire', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());
    const { answer, collected, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: {
        model: model.id,
        input: [
          { type: 'message', role: 'developer', content: 'base instructions' },
          { type: 'message', role: 'user', content: 'hi' },
          { type: 'message', role: 'developer', content: 'inline instructions' },
        ],
        stream: true,
        temperature: 0.7,
        max_output_tokens: 1024,
      } as unknown as CanonicalOpenAIResponsesPayload,
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
    expect(harness.errors).toEqual([]);

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = await readJsonRequest(init) as Record<string, unknown>;
    expect(body.instructions).toBe("You're a helpful assistant.");
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body.input).toEqual([
      { type: 'message', role: 'developer', content: 'base instructions' },
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'message', role: 'developer', content: 'inline instructions' },
    ]);
  });

  test('replaces the same quota family after success via detach while preserving other families', async () => {
    const until = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString();
    const unrelated = {
      fetchedAt: 1,
      data: { observed_at: '2026-06-05T00:00:00.000Z', active_limit: 'other', primary_used_percent: 100, ratelimited_until: until },
    };
    seedAccount({
      quotaSnapshot: {
        premium: {
          fetchedAt: new Date('2026-06-05T00:00:00.000Z').getTime(),
          data: { observed_at: '2026-06-05T00:00:00.000Z', active_limit: 'premium', primary_used_percent: 100, primary_reset_after_at: until, ratelimited_until: until },
        },
        other: unrelated,
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(harness.errors).toEqual([]);

    expect(readQuotaEntry()?.premium?.data.primary_used_percent).toBe(42);
    expect(readQuotaEntry()?.premium?.data.ratelimited_until).toBeUndefined();
    expect(readQuotaEntry()?.other).toEqual(unrelated);
  });

  test('detached quota persistence failure routes to waitUntil without double logging', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());
    const boom = new Error('quota storage offline');
    upstreamsRepo.saveState.mockRejectedValueOnce(boom);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(harness.errors).toContain(boom);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('restores native compaction terminal output and emits compaction_v2 turn metadata', async () => {
    const item: OpenAIResponsesCompactionItemEx = {
      type: 'compaction',
      id: 'cmp_native',
      encrypted_content: 'OPAQUE_NATIVE_BLOB',
      metadata: { turn_id: 'turn_native' },
      internal_chat_message_metadata_passthrough: { turn_id: 'turn_native' },
    };
    const terminal: OpenAIResponsesResultEx = {
      id: 'resp_native',
      object: 'response',
      model: model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseEventsResponse([
      { type: 'response.created', response: { ...terminal, status: 'in_progress' } },
      { type: 'response.in_progress', response: { ...terminal, status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.compaction.compacting', item_id: item.id, output_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: terminal },
    ]));

    const { answer, collected, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: {
        model: model.id,
        input: [{ type: 'compaction_trigger' } as unknown as CanonicalOpenAIResponsesInputItem],
        stream: true,
      },
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
    if (collected?.ok) {
      expect(collected.items).toHaveLength(6);
      expect(collected.items[3]).toMatchObject({ type: 'response.compaction.compacting', item_id: item.id });
      expect(collected.items[5]).toMatchObject({ type: 'response.completed', response: { ...terminal, output: [item] } });
    }
    expect(harness.errors).toEqual([]);

    const headers = new Headers((fetchSpy.mock.calls[0]?.[1] as RequestInit).headers);
    const turnMeta = JSON.parse(headers.get('x-codex-turn-metadata') ?? 'null') as Record<string, unknown>;
    expect(turnMeta.request_kind).toBe('compaction');
    expect(turnMeta.compaction).toMatchObject({ implementation: 'responses_compaction_v2' });
  });

  test('projects moved Lite fields, preserves upstream headers, and normalizes missing SSE content-type', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const wireCall = {
      type: 'function_call' as const,
      id: 'fc_1',
      call_id: 'call_1',
      name: 'lookup',
      namespace: 'functions',
      arguments: '{}',
      status: 'completed' as const,
      future: 'retained',
    };
    const opaque = { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'opaque+encrypted==' };
    const future = { type: 'response.future', data: { retained: true }, sequence_number: 1 };
    const wireResponse = {
      id: 'resp_1',
      object: 'response',
      model: liteModel.id,
      status: 'completed',
      error: null,
      incomplete_details: null,
      output: [wireCall, opaque],
      instructions: null,
      tools: [],
      parallel_tool_calls: false,
      reasoning: { effort: 'medium', summary: 'detailed', context: 'all_turns', mode: 'future_mode' },
      service_tier: 'future_tier',
      tool_choice: 'auto',
      future: 'retained',
    };
    const upstream = sseEventsResponse([
      { type: 'response.output_item.added', output_index: 0, item: wireCall },
      future,
      { type: 'response.output_item.done', output_index: 0, item: wireCall },
      { type: 'response.completed', response: wireResponse },
    ]);
    upstream.headers.delete('content-type');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream);

    const payload: CanonicalOpenAIResponsesPayload = {
      model: liteModel.id,
      input: [],
      instructions: 'Base',
      tools: [tool],
      parallel_tool_calls: true,
      reasoning: { effort: 'low', context: 'current_turn' },
      stream: true,
    };
    const { answer, collected, harness } = await runChatGPTPipeline('openaiResponses', {
      model: liteModel,
      payload,
    });
    expect(answer.http).not.toBeNull();
    expect(getHeader(answer.http!.headers, 'content-type')).toBe('text/event-stream');
    expect(getHeader(answer.http!.headers, CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(getHeader(answer.http!.headers, 'x-upstream-custom')).toBe('retained');
    expect(collected?.ok).toBe(true);
    if (collected?.ok) {
      expect(collected.items).toHaveLength(4);
      expect(collected.items[0]).toMatchObject({ item: wireCall });
      expect(collected.items[1]).toEqual(future);
      expect(collected.items[3]).toMatchObject({
        response: { ...wireResponse, tools: payload.tools, instructions: payload.instructions },
      });
    }
    expect(harness.errors).toEqual([]);

    const wireHeaders = new Headers((fetchSpy.mock.calls[0]?.[1] as RequestInit).headers);
    expect(wireHeaders.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
  });

  test('output restorer protocol conflict inside wrapStream yields terminal Err and cleanly discards remaining source', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_0', summary: [], encrypted_content: 'r' };
    const trailing = { type: 'response.future', data: { extra: true } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseEventsResponse([
      { type: 'response.output_item.added', output_index: 0, item: reasoning },
      { type: 'response.output_item.done', output_index: 1, item: reasoning },
      trailing,
    ]));

    const { answer, collected, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(false);
    if (collected && !collected.ok) {
      expect(collected.items).toHaveLength(1);
      expect(collected.items[0]).toMatchObject({ type: 'response.output_item.added' });
      expect(collected.error).toMatchObject({ kind: 'protocol' });
    }
    expect(harness.errors).toEqual([]);
  });

  test('builds Codex headers, filters noise headers, resolves body turn-metadata before headers, and omits tool_namespaces_info from header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());
    const toolNamespacesInfo = { namespaces: [{ name: 'shell', tools: ['exec'] }] };
    const { harness } = await runChatGPTPipeline('openaiResponses', {
      payload: {
        model: model.id,
        input: [],
        stream: true,
        client_metadata: {
          'x-codex-installation-id': 'downstream-installation',
          session_id: 'body-session',
          'x-codex-window-id': 'thread-1:2',
          'x-codex-turn-metadata': JSON.stringify({
            window_id: 'thread-1:2',
            request_kind: 'compaction',
            tool_namespaces_info: toolNamespacesInfo,
            turn_started_at_unix_ms: 1700000000002,
          }),
          [CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY]: 'true',
          retained: { future: true },
        },
      } as unknown as CanonicalOpenAIResponsesPayload,
      headers: [
        ['cf-connecting-ip', '203.0.113.10'],
        ['forwarded', 'for=203.0.113.10'],
        ['openai-beta', 'responses=experimental'],
        ['originator', 'downstream-originator'],
        ['session-id', 'header-session'],
        ['user-agent', 'curl/8.7.1'],
        ['version', '1'],
        ['x-client-request-id', 'req-123'],
        ['x-codex-beta-features', 'responses_websockets=2026-02-06'],
        ['x-codex-window-id', 'thread-1:0'],
        ['x-codex-turn-metadata', JSON.stringify({ window_id: 'thread-1:0', request_kind: 'turn', turn_started_at_unix_ms: 1700000000000 })],
        ['x-real-ip', '203.0.113.10'],
      ],
    });
    expect(harness.errors).toEqual([]);

    const headers = new Headers((fetchSpy.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get('authorization')).toBe('Bearer at_kv');
    expect(headers.get('chatgpt-account-id')).toBe('acc');
    expect(headers.get('originator')).toBe(CHATGPT_ORIGINATOR);
    expect(headers.get('user-agent')).toBe(CHATGPT_USER_AGENT);
    expect(headers.get('version')).toBe(CHATGPT_CLI_VERSION);
    expect(headers.get('session-id')).toBe('body-session');
    expect(headers.get('thread-id')).toBe('body-session');
    expect(headers.get('x-client-request-id')).toBe('req-123');
    expect(headers.get('x-codex-window-id')).toBe('thread-1:2');
    expect(headers.get('cf-connecting-ip')).toBeNull();
    expect(headers.get('x-codex-beta-features')).toBeNull();
    expect(headers.get(CHATGPT_RESPONSES_LITE_HEADER)).toBeNull();

    const headerMeta = JSON.parse(headers.get('x-codex-turn-metadata') ?? 'null') as Record<string, unknown>;
    expect(headerMeta).toMatchObject({
      installation_id: 'downstream-installation',
      session_id: 'body-session',
      thread_id: 'body-session',
      window_id: 'thread-1:2',
      request_kind: 'compaction',
      turn_started_at_unix_ms: 1700000000002,
    });
    expect(headerMeta.turn_id).toMatch(UUID_V7_RE);
    expect(headerMeta.tool_namespaces_info).toBeUndefined();

    const body = await readJsonRequest(fetchSpy.mock.calls[0]?.[1] as RequestInit) as Record<string, unknown>;
    expect(body.prompt_cache_key).toBe('body-session');
    const clientMeta = body.client_metadata as Record<string, unknown>;
    expect(clientMeta.retained).toEqual({ future: true });
    expect(clientMeta).not.toHaveProperty(CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY);
    const bodyMeta = JSON.parse(clientMeta['x-codex-turn-metadata'] as string) as Record<string, unknown>;
    expect(bodyMeta.tool_namespaces_info).toEqual(toolNamespacesInfo);
  });

  test('injects prompt_cache_key only when caller leaves it absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => sseResponse());
    for (const extra of [{}, { prompt_cache_key: 'caller-cache-key' }, { prompt_cache_key: null }]) {
      await runChatGPTPipeline('openaiResponses', {
        payload: { model: model.id, input: [], stream: true, ...extra } as CanonicalOpenAIResponsesPayload,
        headers: [['session-id', 'cache-session']],
      });
    }
    const injected = await readJsonRequest(fetchSpy.mock.calls[0]?.[1] as RequestInit) as Record<string, unknown>;
    const preserved = await readJsonRequest(fetchSpy.mock.calls[1]?.[1] as RequestInit) as Record<string, unknown>;
    const preservedNull = await readJsonRequest(fetchSpy.mock.calls[2]?.[1] as RequestInit) as Record<string, unknown>;
    expect(injected.prompt_cache_key).toBe('cache-session');
    expect(preserved.prompt_cache_key).toBe('caller-cache-key');
    expect(preservedNull).toHaveProperty('prompt_cache_key', null);
  });

  test('401 retry reuses prepared bytes and Lite choice identically, uses purpose: auxiliary for token exchange, and retries once', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const selectedModel = stubUpstreamModel({
      id: liteModel.id,
      endpoints: { openaiResponses: {} },
      upstreamData: { useResponsesLite: true },
    });
    const encodeSpy = vi.spyOn(responsesLite, 'encodeChatGPTResponsesLiteRequest');
    const usesLiteSpy = vi.spyOn(modelsModule, 'chatgptModelUsesResponsesLite');
    const bodies: string[] = [];
    const headers: Headers[] = [];
    const fetcherPurposes: Array<UpstreamFetcherOptions['purpose'] | undefined> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('/oauth/token')) {
        return oauthTokenResponse({ access_token: 'at_retry', refresh_token: 'rt_retry' });
      }
      bodies.push(await new Response(init?.body).text());
      headers.push(new Headers(init?.headers));
      if (bodies.length === 1) {
        return errorJson(401, { error: { code: 'expired_token', message: 'expired' } });
      }
      return sseEventsResponse([]);
    });

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      model: selectedModel,
      payload: { model: selectedModel.id, input: [], tools: [tool], instructions: 'Base', stream: true },
      fetcher: async (_upstream, opts) => {
        fetcherPurposes.push(opts?.purpose);
        return testFetcher;
      },
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(harness.errors).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetcherPurposes).toEqual([undefined, 'auxiliary', undefined]);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(usesLiteSpy).toHaveBeenCalledTimes(2);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(headers[0]!.get('thread-id')).toMatch(UUID_V7_RE);
    expect(headers[0]!.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(headers[1]!.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(headers[0]!.get('authorization')).toBe('Bearer at_kv');
    expect(headers[1]!.get('authorization')).toBe('Bearer at_retry');
    headers.forEach(header => header.delete('authorization'));
    expect([...headers[1]!]).toEqual([...headers[0]!]);
    expect(readStoredAccount().refresh_token).toBe('rt_retry');
  });

  test('401 token_invalidated on retry attempt persists session_terminated and returns local 503', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(errorJson(401, { error: { code: 'expired_token', message: 'expired' } }))
      .mockResolvedValueOnce(oauthTokenResponse({ access_token: 'at_retry', refresh_token: 'rt_retry' }))
      .mockResolvedValueOnce(errorJson(401, { error: { code: 'token_invalidated', message: 'revoked after retry' } }));

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 503 },
    });
    expect(readStoredAccount().state).toBe('session_terminated');
    expect(readStoredAccount().state_message).toContain('revoked after retry');
    expect(harness.errors).toEqual([]);
  });

  test('401 token_invalidated persists session_terminated and returns local 503 with http: null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorJson(401, { error: { code: 'token_invalidated', message: 'session ended' } }));
    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 503 },
    });
    expect(readStoredAccount().state).toBe('session_terminated');
    expect(readStoredAccount().state_message).toContain('session ended');
    expect(harness.errors).toEqual([]);
  });

  test('401 persistent bubbles after one retry without refreshing a second time', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(errorJson(401, { error: { code: 'expired_token', message: 'expired' } }))
      .mockResolvedValueOnce(oauthTokenResponse({ access_token: 'at2', refresh_token: 'rt_v2' }))
      .mockResolvedValueOnce(errorJson(401, { error: { code: 'expired_token', message: 'still expired' } }));

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http?.status).toBe(401);
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'upstream', status: 401 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(readStoredAccount().refresh_token).toBe('rt_v2');
    expect(harness.errors).toEqual([]);
  });

  test('malformed OAuth refresh id_token persists rotated refresh_token and returns ordinary local 502 error without panicking', async () => {
    seedAccount({ accessToken: null });
    const malformedIdToken = [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 42 } })).toString('base64url'),
      Buffer.from('signature').toString('base64url'),
    ].join('.');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_rotated',
      id_token: malformedIdToken,
      expires_in: 3600,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 502 },
    });
    expect(readStoredAccount().refresh_token).toBe('rt_rotated');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.errors).toEqual([]);
  });

  test('access-only 401 preserves upstream response verbatim without refreshing and detaches terminal state persistence', async () => {
    seedAccount({
      refresh_token: null,
      accessToken: { token: 'at_only', expiresAt: null, refreshedAt: 'now' },
    });
    const upstreamBody = { error: { code: 'token_invalidated', message: 're-import required' } };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      errorJson(401, upstreamBody, { 'x-upstream-marker': 'kept' }),
    );
    const storageBoom = new Error('state write failed');
    upstreamsRepo.saveState.mockRejectedValueOnce(storageBoom);

    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http?.status).toBe(401);
    expect(getHeader(answer.http!.headers, 'x-upstream-marker')).toBe('kept');
    expect(answer.outcome).toEqual({
      kind: 'error',
      error: {
        body: upstreamBody,
        source: 'upstream',
        status: 401,
        headers: answer.http!.headers,
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.errors).toContain(storageBoom);
  });

  test('429 persists quota with ratelimited_until and returns upstream 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorJson(
      429,
      { error: { type: 'usage_limit_reached', message: 'cap reached', resets_in_seconds: 7200 } },
      {
        'x-codex-primary-used-percent': '100',
        'x-codex-secondary-used-percent': '35',
        'x-codex-active-limit': 'premium',
        'x-codex-primary-reset-after-seconds': '3600',
        'x-codex-secondary-reset-after-seconds': '7200',
      },
    ));
    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      payload: { model: model.id, input: [], stream: true },
    });
    expect(answer.http?.status).toBe(429);
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'upstream', status: 429 },
    });
    expect(harness.errors).toEqual([]);

    const stored = readQuotaEntry();
    expect(stored?.premium?.data.ratelimited_until).toBe(
      new Date(Date.parse(stored!.premium!.data.observed_at) + 3600 * 1000).toISOString(),
    );
  });

  test('waiter abort during 401 refresh leaves detached OAuth rotation completing and persisting via waitUntil', async () => {
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => {
      markOAuthStarted = resolve;
    });
    let resolveOAuth!: (res: Response) => void;
    const oauthPending = new Promise<Response>(resolve => {
      resolveOAuth = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url).includes('/oauth/token')) {
        markOAuthStarted();
        return await oauthPending;
      }
      return errorJson(401, { error: { code: 'expired_token', message: 'expired' } });
    });

    const harness = createTestHostScope();
    const pipeline = chatgptUpstreamPlugin.pipelines.openaiResponses!;
    const call = harness.host.run(
      entryForUpstreamPipeline(pipeline),
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model,
        payload: { model: model.id, input: [], stream: true },
      },
      { services: stubUpstreamServices({ repo: runtimeRepo, fetcher: async () => testFetcher }) },
    );

    await oauthStarted;
    harness.abort(new Error('downstream disconnected'));
    const answer = await call;

    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 503 },
    });

    resolveOAuth(oauthTokenResponse({ access_token: 'at_after_abort', refresh_token: 'rt_after_abort' }));
    harness.host.discard(call);
    harness.host.close();
    await harness.settle();

    expect(readStoredAccount().refresh_token).toBe('rt_after_abort');
    expect(readStoredAccount().accessToken?.token).toBe('at_after_abort');
    expect(harness.errors).toEqual([]);
  });

  test('non-OK upstream responses preserve status, headers (including Lite markers), and body text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('upstream bytes\nnot JSON', {
      status: 503,
      headers: {
        'content-type': 'application/problem+json',
        'x-upstream-custom': 'retained',
        [CHATGPT_RESPONSES_LITE_HEADER]: 'true',
      },
    }));
    const { answer, harness } = await runChatGPTPipeline('openaiResponses', {
      model: liteModel,
      payload: { model: liteModel.id, input: [], stream: true },
    });
    expect(answer.http?.status).toBe(503);
    expect(getHeader(answer.http!.headers, CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(getHeader(answer.http!.headers, 'content-type')).toBe('application/problem+json');
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'upstream', status: 503, body: 'upstream bytes\nnot JSON' },
    });
    expect(harness.errors).toEqual([]);
  });
});

describe('chatgpt standard operations', () => {
  test('openaiResponsesCompact preserves Lite encoding, compact extension fields, and caller-positioned tools carrier', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const opaque = { type: 'compaction', id: 'cmp_item', encrypted_content: 'opaque+encrypted==' };
    let sentWire: Record<string, unknown> | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sentWire = await readJsonRequest(init as RequestInit) as Record<string, unknown>;
      expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/responses/compact');
      expect(new Headers(init?.headers).get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
      return Response.json({
        id: 'cmp_resource',
        object: 'response.compaction',
        output: [...(sentWire.input as unknown[]), opaque],
      });
    });

    const payload = {
      model: liteModel.id,
      instructions: 'Old instructions',
      tools: [tool],
      parallel_tool_calls: true,
      reasoning: { effort: 'high' },
      text: { verbosity: 'high' },
      input: [
        { type: 'additional_tools', role: 'developer', id: 'at_caller', tools: [{ type: 'custom', name: 'patch' }] },
        { type: 'message', role: 'user', content: 'Continue' },
      ],
    } as unknown as CanonicalOpenAIResponsesCompactPayload;
    const { answer, harness } = await runChatGPTPipeline('openaiResponsesCompact', {
      model: liteModel,
      payload,
      headers: [['thread-id', 'compact-replay-thread']],
    });
    expect(answer.outcome.kind).toBe('result');
    if (answer.outcome.kind === 'result') {
      expect(answer.outcome.value.output).toEqual([...(sentWire!.input as unknown[]), opaque]);
    }
    expect(sentWire).not.toHaveProperty('stream');
    expect(sentWire).not.toHaveProperty('store');
    expect(sentWire).not.toHaveProperty('client_metadata');
    expect(sentWire!.parallel_tool_calls).toBe(false);
    expect(sentWire!.text).toEqual({ verbosity: 'high' });
    expect(harness.errors).toEqual([]);
  });

  test('openaiResponsesCompact reuses prepared bytes and Lite headers identically across 401 retry', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const encodeSpy = vi.spyOn(responsesLite, 'encodeChatGPTResponsesLiteRequest');
    const bodies: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('/oauth/token')) return oauthTokenResponse({ access_token: 'at_retry', refresh_token: 'rt_retry' });
      bodies.push(await new Response(init?.body).text());
      if (bodies.length === 1) return errorJson(401, { error: { code: 'expired_token', message: 'expired' } });
      return compactJsonResponse();
    });

    const { answer, harness } = await runChatGPTPipeline('openaiResponsesCompact', {
      model: liteModel,
      payload: { model: liteModel.id, input: [], tools: [tool], instructions: 'Base' } as unknown as CanonicalOpenAIResponsesCompactPayload,
    });
    expect(answer.outcome.kind).toBe('result');
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(harness.errors).toEqual([]);
  });

  test('openaiImagesGenerations uses when-present quota policy without overwriting existing quota on headerless 200', async () => {
    const quotaSnapshot: ChatGPTQuotaSnapshotEntryMap = {
      premium: { fetchedAt: 1, data: { observed_at: '2026-01-01T00:00:00Z', active_limit: 'premium', primary_used_percent: 42 } },
    };
    seedAccount({ accessToken: { ...freshAccessToken, planType: 'plus' }, quotaSnapshot });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(200, { created: 1, data: [{ b64_json: 'aW1hZ2U=' }] }));

    const first = await runChatGPTPipeline('openaiImagesGenerations', {
      model: imageModel,
      payload: { model: imageModel.id, prompt: 'an orange circle' },
    });
    expect(first.answer.http?.status).toBe(200);
    expect(first.answer.outcome).toMatchObject({ kind: 'result', value: { created: 1 } });
    expect(readQuotaEntry()).toEqual(quotaSnapshot);
    expect(upstreamsRepo.writes).toEqual([]);
    expect(first.harness.background).toHaveLength(0);
  });

  test('openaiImagesGenerations rejects a refreshed Free plan pre-dial with local 403', async () => {
    seedAccount({ accessToken: null });
    const preDialFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(oauthTokenResponse({ planType: 'free' }));
    const freePreDial = await runChatGPTPipeline('openaiImagesGenerations', {
      model: imageModel,
      payload: { model: imageModel.id, prompt: 'an orange circle' },
    });
    expect(freePreDial.answer.http).toBeNull();
    expect(freePreDial.answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 403, body: { error: { type: 'image_tools_unavailable' } } },
    });
    expect(preDialFetch).toHaveBeenCalledTimes(1);
    expect(String(preDialFetch.mock.calls[0]?.[0])).toContain('/oauth/token');
  });

  test('openaiImagesGenerations reuses a sibling winner Free token on 401 without re-minting and returns local 403', async () => {
    seedAccount({ accessToken: { ...freshAccessToken, token: 'at_failed', planType: 'plus' } });
    const winner: ChatGPTAccessTokenEntry = {
      token: 'at_winner',
      expiresAt: farFutureMs,
      refreshedAt: '2026-08-10T00:00:02.000Z',
      planType: 'free',
      planObservedAt: '2026-08-10T00:00:02.000Z',
    };
    const siblingFetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      seedAccount({ refresh_token: 'rt_winner', accessToken: winner });
      return errorJson(401, { error: { code: 'expired_token', message: 'expired' } });
    });
    const downgraded = await runChatGPTPipeline('openaiImagesGenerations', {
      model: imageModel,
      payload: { model: imageModel.id, prompt: 'an orange circle' },
    });
    expect(downgraded.answer.http).toBeNull();
    expect(downgraded.answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 403, body: { error: { type: 'image_tools_unavailable' } } },
    });
    expect(siblingFetch).toHaveBeenCalledTimes(1);
    expect(readStoredAccount().accessToken).toEqual(winner);
  });

  test('openaiImagesEdits sends uploads as JSON data URLs with forwarded originator', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      created: 1,
      data: [{ b64_json: 'ZWRpdA==' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const { answer, harness } = await runChatGPTPipeline('openaiImagesEdits', {
      model: imageModel,
      headers: [['originator', 'chatgpt_cca']],
      payload: {
        images: [{
          type: 'upload',
          file: { name: 'image.png', mediaType: 'image/png', bytes: new TextEncoder().encode('image') },
        }],
        parameters: { prompt: 'make it blue' },
      },
    });
    expect(answer.http?.status).toBe(200);
    expect(answer.outcome).toEqual({
      kind: 'result',
      value: { created: 1, data: [{ b64_json: 'ZWRpdA==' }] },
    });
    expect(harness.errors).toEqual([]);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/images/edits');
    expect(new Headers(init.headers).get('originator')).toBe('chatgpt_cca');
    expect(await readJsonRequest(init)).toEqual({
      prompt: 'make it blue',
      images: [{ image_url: 'data:image/png;base64,aW1hZ2U=' }],
      model: 'gpt-image-2',
    });
  });

  test('alphaSearch posts to /codex/alpha/search with selected model, auth, and turn metadata', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      encrypted_output: null,
      output: 'Search result',
      results: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const { answer, harness } = await runChatGPTPipeline('alphaSearch', {
      headers: [['x-codex-turn-metadata', '{"turn_id":"turn-search"}']],
      payload: { id: 'search-session', commands: { search_query: [{ q: 'Floway' }] } },
    });
    expect(answer.http?.status).toBe(200);
    expect(answer.outcome).toEqual({
      kind: 'result',
      value: { encrypted_output: null, output: 'Search result', results: [] },
    });
    expect(harness.errors).toEqual([]);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/alpha/search');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer at_kv');
    expect(headers.get('chatgpt-account-id')).toBe('acc');
    expect(headers.get('x-codex-turn-metadata')).toBe('{"turn_id":"turn-search"}');
    expect(await readJsonRequest(init)).toMatchObject({
      id: 'search-session',
      model: 'gpt-5.4',
      commands: { search_query: [{ q: 'Floway' }] },
    });
  });

  test('alphaSearch fails explicitly when payload is missing id instead of fabricating a UUID', async () => {
    await expect(runChatGPTPipeline('alphaSearch', {
      payload: { commands: { search_query: [{ q: 'Floway' }] } },
    })).rejects.toThrow('Normalized ChatGPT alpha search request is missing id');
  });
});

describe('chatgpt bespoke stages canary preservation', () => {
  test('authorizeAndRetry, observeQuota, and parseResponses preserve unknown response canary facts and keep credentials out of facts', async () => {
    const canarySpace = withCanarySpace(upstreamOperationFacts<'openaiResponses'>());
    let seenFactKeys: string[] = [];
    let seenAuthEntry: unknown;
    const canaryEnding = canarySpace.defineStage({
      name: 'test:canary-ending',
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
      },
      return: {
        provides: {
          'http.result': required<HttpTransportResult>(),
          [PIPELINE_CANARY_KEY]: required<unknown>(),
        },
      },
      execute: async facts => {
        seenFactKeys = Object.keys(facts);
        seenAuthEntry = facts['http.headers'].find(([name]) => name.toLowerCase() === 'authorization')?.[1];
        return withCanaryResponse({
          'http.result': {
            ok: true as const,
            value: {
              status: 400,
              headers: [['content-type', 'application/json']] as HttpHeaders,
              body: null,
              startedAt: Date.now(),
            },
          },
        }, 'chatgpt-canary-value');
      },
    });

    const pipeline = canarySpace.compose('test:chatgpt-canary', {
      entry: upstreamEntrySlots<'openaiResponses'>(),
      exit: withCanaryExit({
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      }),
      stages: [
        chatgptOpenAIResponsesAuthorizeStage,
        createObserveQuotaStage<'openaiResponses'>({ quotaPolicy: 'always' }),
        parseResponsesStage,
      ],
      ending: canaryEnding,
    });

    const harness = createTestHostScope();
    const call = harness.host.run(
      asEntry(pipeline),
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model,
        payload: { model: model.id, input: [], stream: true },
      },
      { services: stubUpstreamServices({ repo: runtimeRepo, fetcher: async () => testFetcher }) },
    );
    const answer = await call;
    expect(answer[PIPELINE_CANARY_KEY]).toBe('chatgpt-canary-value');
    expect(answer.http?.status).toBe(400);
    expect(seenFactKeys).not.toContain('chatgpt.account');
    expect(typeof seenAuthEntry).toBe('object');
    expect(seenAuthEntry).not.toBeNull();
    expect(String(seenAuthEntry)).toBe('[secret]');
    expect(typeof (seenAuthEntry as { map?: unknown }).map).toBe('function');
    harness.host.discard(call);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });
});

describe('real-seam concurrent control-plane and data-plane OAuth single-flight refresh', () => {
  const oauthTokenUrl = 'https://auth.openai.com/oauth/token';

  const makeOAuthResponse = (accessToken: string, refreshToken: string): Response => new Response(JSON.stringify({
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: 3600,
    id_token: [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({
        email: 'a@b.com',
        'https://api.openai.com/auth': { chatgpt_account_id: 'acc', chatgpt_user_id: 'usr', chatgpt_plan_type: 'plus' },
      })).toString('base64url'),
      Buffer.from('sig').toString('base64url'),
    ].join('.'),
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const makeModelsResponse = (): Response => new Response(JSON.stringify({
    models: [{ slug: 'gpt-5.4', display_name: 'gpt-5.4', supported_in_api: true, context_window: 200000 }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const responsesEntry = entryForUpstreamPipeline(chatgptUpstreamPlugin.pipelines.openaiResponses!);

  test('shares one /oauth/token flight between data-plane openaiResponses and control-plane getModels when data-plane aborts', async () => {
    currentRecord = makeRecord({ accounts: [{ ...activeAccount, accessToken: null }] });

    let oauthCalls = 0;
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });
    let modelsAuthHeader: string | null = null;

    const sharedFetcher: Fetcher = async (url, init) => {
      if (url === oauthTokenUrl) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return makeOAuthResponse('at_cp_dp_rotated', 'rt_v2');
      }
      if (url.includes('/codex/models')) {
        modelsAuthHeader = new Headers(init?.headers).get('authorization');
        return makeModelsResponse();
      }
      return sseResponse();
    };

    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      responsesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model,
        payload: { model: model.id, input: [], stream: true },
      },
      { services: stubUpstreamServices({ repo: runtimeRepo, fetcher: async () => sharedFetcher }) },
    );

    await oauthStarted;

    // Control plane joins the exact same in-flight OAuth rotation.
    const cpModelsPromise = chatgptUpstreamPlugin.getModels(currentRecord, {
      fetcher: sharedFetcher,
      repo: runtimeRepo,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Abort the data-plane waiter; the flight must survive for control-plane getModels.
    harness.host.abort(dpCall, new Error('client disconnected'));
    releaseOAuth();

    const [dpOutcome, models] = await Promise.all([dpCall, cpModelsPromise]);
    expect(oauthCalls).toBe(1);
    expect(dpOutcome.outcome.kind).toBe('error');
    expect(modelsAuthHeader).toBe('Bearer at_cp_dp_rotated');
    expect(models.some(m => m.id === 'gpt-5.4')).toBe(true);
    expect((currentRecord.state as ChatGPTUpstreamState).accounts[0]!.refresh_token).toBe('rt_v2');

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });

  test('aborting one waiter on shared /oauth/token failure surfaces error to survivor without duplicate waitUntil errors', async () => {
    currentRecord = makeRecord({ accounts: [{ ...activeAccount, accessToken: null }] });

    let oauthCalls = 0;
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });

    const sharedFetcher: Fetcher = async url => {
      if (url === oauthTokenUrl) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return new Response('upstream oauth outage', { status: 500 });
      }
      return sseResponse();
    };

    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      responsesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model,
        payload: { model: model.id, input: [], stream: true },
      },
      { services: stubUpstreamServices({ repo: runtimeRepo, fetcher: async () => sharedFetcher }) },
    );

    await oauthStarted;

    const cpModelsPromise = chatgptUpstreamPlugin.getModels(currentRecord, {
      fetcher: sharedFetcher,
      repo: runtimeRepo,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Abort data-plane waiter while control-plane stays alive to receive the shared failure.
    harness.host.abort(dpCall, new Error('dp cancelled'));
    releaseOAuth();

    const [dpResult] = await Promise.all([
      dpCall,
      expect(cpModelsPromise).rejects.toThrow(/500/),
    ]);
    expect(oauthCalls).toBe(1);
    expect(dpResult.outcome.kind).toBe('error');

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });

  test('coalesces a data-plane 401 retry with a concurrent control-plane forced refresh onto one /oauth/token flight', async () => {
    currentRecord = makeRecord({
      accounts: [{
        ...activeAccount,
        accessToken: { token: 'at_stale_401', expiresAt: farFutureMs, refreshedAt: '2026-06-01T00:00:00.000Z' },
      }],
    });

    let oauthCalls = 0;
    let responsesCalls = 0;
    const seenResponsesAuth: Array<string | null> = [];
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });

    const sharedFetcher: Fetcher = async (url, init) => {
      if (url === oauthTokenUrl) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return makeOAuthResponse('at_coalesced_401', 'rt_v2');
      }
      responsesCalls += 1;
      const auth = new Headers(init?.headers).get('authorization');
      seenResponsesAuth.push(auth);
      if (responsesCalls === 1) {
        return new Response(JSON.stringify({ detail: 'expired token' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse();
    };

    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      responsesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model,
        payload: { model: model.id, input: [], stream: true },
      },
      { services: stubUpstreamServices({ repo: runtimeRepo, fetcher: async () => sharedFetcher }) },
    );

    // Wait until DP receives 401 and enters its failedAccessToken refresh flight.
    await oauthStarted;

    // Concurrent control-plane forced refresh joins the exact same in-flight rotation.
    const cpForcedPromise = ensureChatGPTAccessToken({
      upstreamId: currentRecord.id,
      accountId: 'acc',
      repo: runtimeRepo.upstreams,
      fetcher: sharedFetcher,
      force: true,
    });
    await Promise.resolve();
    await Promise.resolve();

    releaseOAuth();

    const [dpResult, cpEntry] = await Promise.all([dpCall, cpForcedPromise]);
    expect(oauthCalls).toBe(1);
    expect(responsesCalls).toBe(2);
    expect(seenResponsesAuth).toEqual(['Bearer at_stale_401', 'Bearer at_coalesced_401']);
    expect(cpEntry.token).toBe('at_coalesced_401');
    expect(dpResult.outcome.kind).toBe('stream');
    if (dpResult.outcome.kind !== 'stream') throw new Error('expected stream');
    const collected = await collectManagedStream(harness.host, dpResult.outcome.stream);
    expect(collected.ok).toBe(true);

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });
});
