import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ensureClaudeCodeAccessToken } from '../src/access-token.ts';
import { buildClaudeCodeCatalog, type ClaudeCodeApiModel } from '../src/models.ts';
import { authorizeAndRetryStage } from '../src/pipelines/chat/anthropic-messages/stages/authorize-and-retry.ts';
import { observeQuotaStage } from '../src/pipelines/chat/anthropic-messages/stages/observe-quota.ts';
import { observeSentinelStage } from '../src/pipelines/chat/anthropic-messages/stages/observe-sentinel.ts';
import { observeStreamStage } from '../src/pipelines/chat/anthropic-messages/stages/observe-stream.ts';
import { shapeRequestStage } from '../src/pipelines/chat/anthropic-messages/stages/shape-request.ts';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeQuotaSnapshotEntry,
  ClaudeCodeUpstreamState,
} from '../src/state.ts';
import { claudeCodeUpstreamPlugin } from '../src/upstream.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, required, type Entry } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import {
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  readJsonRequest,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  testFetcher,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';
import {
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type FlagId,
  type UpstreamFetcherOptions,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_provider';

type WireAnthropicMessagesPayload = AnthropicMessagesPayload & {
  system: AnthropicMessagesTextBlockParam[];
  metadata: { user_id: string };
};

const API_MODELS: ClaudeCodeApiModel[] = [
  { id: 'claude-sonnet-4-5-20250929', display_name: 'Claude Sonnet 4.5', max_input_tokens: 1_000_000 },
];
const sonnetUpstreamModel = buildClaudeCodeCatalog(API_MODELS, [] as readonly FlagId[])
  .find(m => m.id === 'claude-sonnet-4-5')!;

const freshAccessTokenEntry: ClaudeCodeAccessTokenEntry = {
  token: 'at_cached',
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  refreshedAt: new Date(Date.now() - 60 * 1000).toISOString(),
};

const baseAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: freshAccessTokenEntry,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC',
  enabled: true,
  usageRefreshIntervalMinutes: 15,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {
    accounts: [{
      email: 'a@b.com',
      accountUuid: 'acc-1',
      organizationUuid: null,
      subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_5x',
    }],
  },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const makeSnapshot = (record: UpstreamRecord): UpstreamSnapshot => stubUpstreamSnapshot({
  id: record.id,
  kind: 'claude-code',
  name: record.name,
  enabled: record.enabled,
  usageRefreshIntervalMinutes: record.usageRefreshIntervalMinutes,
  config: record.config,
  proxyFallbackList: record.proxyFallbackList,
});

const sseResponse = (extraHeaders: Record<string, string> = {}): Response => new Response(
  new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      ));
      controller.enqueue(enc.encode(
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ));
      controller.close();
    },
  }),
  {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-5h-reset': '1781805000',
      'anthropic-ratelimit-unified-5h-utilization': '0.25',
      ...extraHeaders,
    },
  },
);

const errorJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extraHeaders } });

const minimalBody: AnthropicMessagesPayload = {
  model: 'claude-sonnet-4-5',
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hello' }],
};

let currentRecord: UpstreamRecord;
let repo: UpstreamRuntimeRepo;
let recordedMetrics: Array<{ upstreamId: string; name: string; labels: Record<string, unknown>; value: number; timestamp: number }>;
let fetcherPurposes: Array<UpstreamFetcherOptions['purpose']>;
let services: UpstreamServices;
let mockFetcher: ReturnType<typeof vi.fn<Fetcher>>;

const currentState = (): ClaudeCodeUpstreamState =>
  currentRecord.state as ClaudeCodeUpstreamState;

const readQuotaEntry = (): ClaudeCodeQuotaSnapshotEntry | null =>
  currentState().accounts[0]!.quotaSnapshot;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): void => {
  const account = { ...baseAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
};

const entryForAnthropicMessagesPipeline = (
  pipeline: UpstreamPipeline<'anthropicMessages'>,
): Entry<UpstreamRequestEntry<'anthropicMessages'>, UpstreamResponseExit<'anthropicMessages'>, UpstreamServices> => {
  const space = upstreamOperationFacts<'anthropicMessages'>();
  const dispatch = space.defineStage({
    name: `test:enter:${pipeline.name}`,
    request: { needs: upstreamEntrySlots<'anthropicMessages'>() },
    into: {
      target: {
        request: { provides: upstreamEntrySlots<'anthropicMessages'>() },
        response: {
          needs: upstreamExitSlots<'anthropicMessages'>(),
          provides: upstreamExitSlots<'anthropicMessages'>(),
        },
      },
    },
    execute: async (facts, scope) => await scope.into.target(facts),
  });
  return asEntry(space.compose(`test:entry:${pipeline.name}`, {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: upstreamExitSlots<'anthropicMessages'>(),
    stages: [],
    ending: dispatch,
    targets: { target: pipeline },
  }));
};

const entry = entryForAnthropicMessagesPipeline(claudeCodeUpstreamPlugin.pipelines.anthropicMessages!);

const runMessages = async (options: {
  headers?: HttpHeaders;
  body?: AnthropicMessagesPayload;
  anthropicBeta?: readonly string[];
  model?: typeof sonnetUpstreamModel;
  customServices?: UpstreamServices;
} = {}) => {
  const harness = createTestHostScope();
  const call = harness.host.run(
    entry,
    {
      'http.headers': options.headers ?? [],
      upstream: makeSnapshot(currentRecord),
      model: options.model ?? sonnetUpstreamModel,
      payload: {
        body: options.body ?? minimalBody,
        anthropicBeta: options.anthropicBeta ?? [],
      },
    },
    { services: options.customServices ?? services },
  );
  const answer = await call;
  let streamEvents;
  if (answer.outcome.kind === 'stream') {
    streamEvents = await collectManagedStream(harness.host, answer.outcome.stream);
  }
  harness.host.discard(call);
  harness.host.close();
  await harness.settle();
  return { answer, streamEvents, harness };
};

beforeEach(() => {
  vi.useRealTimers();
  seedAccount();
  recordedMetrics = [];
  fetcherPurposes = [];
  mockFetcher = vi.fn<Fetcher>(async () => sseResponse());
  repo = stubUpstreamRuntimeRepo({
    recordUpstreamMetric: async (id, name, labels, value, timestamp) => {
      recordedMetrics.push({ upstreamId: id, name, labels, value, timestamp });
    },
    upstreams: {
      getById: async () => ({ ...currentRecord, version: 1 }),
      saveState: async (_id, mutate) => {
        currentRecord = { ...currentRecord, state: mutate(currentRecord.state, 1) };
      },
    },
  });
  services = stubUpstreamServices({
    repo,
    fetcher: async (_upstream, opts) => {
      fetcherPurposes.push(opts?.purpose);
      return mockFetcher;
    },
  });
});

afterEach(() => vi.restoreAllMocks());

describe('claudeCodeUpstreamPlugin — Anthropic Messages pipeline', () => {
  test('unshaped request applies cohesive mimicry (3-block system, pinned headers, metadata.user_id, stream:true)', async () => {
    const { answer, streamEvents, harness } = await runMessages({
      headers: [['x-unlisted-header', 'should-be-stripped']],
      body: { ...minimalBody, stream: false },
    });

    expect(harness.errors).toEqual([]);
    expect(answer.outcome.kind).toBe('stream');
    expect(streamEvents?.ok).toBe(true);
    expect(answer.http?.status).toBe(200);
    expect(answer.http?.body).toBeNull();
    expect(answer.usageModelKey).toBeUndefined();

    const [url, init] = mockFetcher.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages?beta=true');
    const wireHeaders = new Headers((init as RequestInit).headers);
    expect(wireHeaders.get('user-agent')).toMatch(/^claude-cli\//);
    expect(wireHeaders.get('anthropic-beta')).toBeTruthy();
    expect(wireHeaders.get('authorization')).toBe('Bearer at_cached');
    expect(wireHeaders.get('x-unlisted-header')).toBeNull();

    const body = await readJsonRequest(init as RequestInit) as WireAnthropicMessagesPayload;
    expect(body.stream).toBe(true);
    expect(body.model).toBe('claude-sonnet-4-5-20250929');
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system).toHaveLength(3);
    expect(body.system[0]!.text).toMatch(/^x-anthropic-billing-header:/);
    expect(body.system[1]!.text).toMatch(/^You are Claude Code/);
    expect(body.system[2]!.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    expect(body.metadata.user_id.startsWith('{')).toBe(true);

    // Detached quota persistence landed cleanly with metrics.
    expect(readQuotaEntry()?.data.fiveHour?.utilization).toBe(0.25);
    expect(recordedMetrics.some(m => m.name === 'quota.utilization' && m.labels.quota === 'five_hour' && m.value === 25)).toBe(true);
  });

  test('shaped request preserves allowlisted headers, anthropicBeta, system, and metadata.user_id', async () => {
    const userId = JSON.stringify({
      device_id: 'd'.repeat(32),
      account_uuid: '',
      session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    const { answer, harness } = await runMessages({
      headers: [
        ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
        ['x-app', 'cli'],
        ['anthropic-version', '2023-06-01'],
        ['x-stainless-package-version', '0.112.1'],
        ['x-claude-code-session-id', 'sess-abc'],
        ['x-client-request-id', 'req-xyz'],
        ['x-drop-me', 'gone'],
      ],
      anthropicBeta: ['oauth-2025-04-20', 'claude-code-20250219'],
      body: {
        ...minimalBody,
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
      },
    });

    expect(harness.errors).toEqual([]);
    expect(answer.outcome.kind).toBe('stream');

    const [, init] = mockFetcher.mock.calls[0]!;
    const body = await readJsonRequest(init as RequestInit) as WireAnthropicMessagesPayload;
    expect(body.system).toHaveLength(1);
    expect(body.system[0]!.text).toMatch(/^You are Claude Code/);
    expect(body.metadata.user_id).toBe(userId);

    const wireHeaders = new Headers((init as RequestInit).headers);
    expect(wireHeaders.get('user-agent')).toBe('claude-cli/2.1.280 (external, cli)');
    expect(wireHeaders.get('x-app')).toBe('cli');
    expect(wireHeaders.get('anthropic-beta')).toBe('oauth-2025-04-20,claude-code-20250219');
    expect(wireHeaders.get('anthropic-version')).toBe('2023-06-01');
    expect(wireHeaders.get('x-stainless-package-version')).toBe('0.112.1');
    expect(wireHeaders.get('x-claude-code-session-id')).toBe('sess-abc');
    expect(wireHeaders.get('x-client-request-id')).toBe('req-xyz');
    expect(wireHeaders.get('x-drop-me')).toBeNull();
    expect(wireHeaders.get('authorization')).toBe('Bearer at_cached');
    expect(wireHeaders.get('content-type')).toBe('application/json');
  });

  test('pre-dial gates: non-active account returns local 503 with http: null', async () => {
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });
    const { answer } = await runMessages();

    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('local');
      expect(answer.outcome.error.status).toBe(503);
    }
    expect(mockFetcher).not.toHaveBeenCalled();
  });

  test('pre-dial gates: rejected shared quota returns local 429 with retry-after and http: null', async () => {
    const resetIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    seedAccount({
      quotaSnapshot: {
        fetchedAt: Date.now(),
        data: {
          status: 'rejected',
          reset: resetIso,
          fallbackAvailable: null,
          fallbackPercentage: null,
          representativeClaim: 'five_hour',
          overage: null,
          fiveHour: null,
          sevenDay: null,
          raw: {},
        },
      },
    });
    const { answer } = await runMessages();

    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('local');
      expect(answer.outcome.error.status).toBe(429);
      expect(getHeader(answer.outcome.error.headers ?? [], 'retry-after')).toBeTruthy();
    }
    expect(mockFetcher).not.toHaveBeenCalled();
  });

  test('Fable 429 gates subsequent Fable calls while allowing sibling models', async () => {
    const resetSeconds = Math.floor(Date.now() / 1000) + 6 * 24 * 60 * 60;
    const quotaHeaders = {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-representative-claim': 'seven_day_overage_included',
      'anthropic-ratelimit-unified-reset': String(resetSeconds),
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-7d-utilization': '0.62',
      'anthropic-ratelimit-unified-7d-reset': String(resetSeconds),
      'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
      'anthropic-ratelimit-unified-7d_oi-reset': String(resetSeconds),
      'retry-after': String(6 * 24 * 60 * 60),
    };
    const fableModel = stubUpstreamModel({
      ...sonnetUpstreamModel,
      id: 'public-fable-alias',
      upstreamModelId: 'claude-fable-5-1',
      upstreamData: { upstreamModelId: 'claude-fable-5-1' },
    });
    const upstreamBody = { error: { type: 'rate_limit_error', message: 'Fable weekly allowance exhausted' } };
    mockFetcher.mockResolvedValueOnce(errorJson(429, upstreamBody, quotaHeaders));

    const first = await runMessages({ model: fableModel });
    expect(first.answer.http?.status).toBe(429);
    expect(first.answer.outcome.kind).toBe('error');
    if (first.answer.outcome.kind === 'error') {
      expect(first.answer.outcome.error.body).toEqual(upstreamBody);
    }
    expect(readQuotaEntry()).toMatchObject({
      modelId: 'claude-fable-5-1',
      data: { status: 'rejected', representativeClaim: 'seven_day_overage_included' },
    });

    const again = await runMessages({ model: fableModel });
    expect(again.answer.http).toBeNull();
    expect(again.answer.outcome.kind).toBe('error');
    if (again.answer.outcome.kind === 'error') {
      expect(again.answer.outcome.error.status).toBe(429);
      expect(again.answer.outcome.error.source).toBe('local');
    }
    expect(mockFetcher).toHaveBeenCalledTimes(1);

    mockFetcher.mockResolvedValueOnce(sseResponse());
    const sibling = await runMessages({ model: sonnetUpstreamModel });
    expect(sibling.answer.outcome.kind).toBe('stream');
    expect(mockFetcher).toHaveBeenCalledTimes(2);
  });

  test('401 on cached token discards first call, refreshes via auxiliary fetcher, and retries once', async () => {
    const auxFetcher = vi.fn<Fetcher>(async () => new Response(JSON.stringify({
      access_token: 'at_new',
      refresh_token: 'rt_v2',
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    mockFetcher
      .mockResolvedValueOnce(errorJson(401, { error: { type: 'authentication_error', message: 'expired' } }))
      .mockResolvedValueOnce(sseResponse());

    const customServices = stubUpstreamServices({
      repo,
      fetcher: async (_upstream, opts) => {
        fetcherPurposes.push(opts?.purpose);
        return opts?.purpose === 'auxiliary' ? auxFetcher : mockFetcher;
      },
    });

    const { answer, streamEvents, harness } = await runMessages({ customServices });
    expect(harness.errors).toEqual([]);
    expect(answer.outcome.kind).toBe('stream');
    expect(streamEvents?.ok).toBe(true);
    expect(auxFetcher).toHaveBeenCalledTimes(1);
    expect(mockFetcher).toHaveBeenCalledTimes(2);
    expect(fetcherPurposes).toContain('auxiliary');
    expect(new Headers((mockFetcher.mock.calls[0]![1] as RequestInit).headers).get('authorization')).toBe('Bearer at_cached');
    expect(new Headers((mockFetcher.mock.calls[1]![1] as RequestInit).headers).get('authorization')).toBe('Bearer at_new');
    expect(currentState().accounts[0]!.accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0]!.refreshToken).toBe('rt_v2');
  });

  test('401 on freshly-minted token does not retry and surfaces upstream 401 verbatim', async () => {
    seedAccount({ accessToken: null });
    const auxFetcher = vi.fn<Fetcher>(async () => new Response(JSON.stringify({
      access_token: 'at_fresh',
      refresh_token: 'rt_v2',
      token_type: 'Bearer',
      expires_in: 600,
      scope: 'user:inference',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const body401 = { error: { type: 'authentication_error', message: 'still unauthorized' } };
    mockFetcher.mockResolvedValueOnce(errorJson(401, body401));

    const customServices = stubUpstreamServices({
      repo,
      fetcher: async (_upstream, opts) => (opts?.purpose === 'auxiliary' ? auxFetcher : mockFetcher),
    });

    const { answer } = await runMessages({ customServices });
    expect(answer.http?.status).toBe(401);
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('upstream');
      expect(answer.outcome.error.body).toEqual(body401);
    }
    expect(auxFetcher).toHaveBeenCalledTimes(1);
    expect(mockFetcher).toHaveBeenCalledTimes(1);
  });

  test('401 followed by terminal OAuth failure returns local 503 with http: null', async () => {
    const auxFetcher = vi.fn<Fetcher>(async () => errorJson(400, {
      error: 'invalid_grant',
      error_description: 'Refresh token revoked',
    }));
    mockFetcher.mockResolvedValueOnce(errorJson(401, { error: { type: 'authentication_error', message: 'expired' } }));

    const customServices = stubUpstreamServices({
      repo,
      fetcher: async (_upstream, opts) => (opts?.purpose === 'auxiliary' ? auxFetcher : mockFetcher),
    });

    const { answer, harness } = await runMessages({ customServices });
    expect(harness.errors).toEqual([]);
    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('local');
      expect(answer.outcome.error.status).toBe(503);
    }
    expect(currentState().accounts[0]!.state).toBe('refresh_failed');
  });

  test('transient OAuth failure maps to local 502 error outcome instead of panicking', async () => {
    seedAccount({ accessToken: null });
    const auxFetcher = vi.fn<Fetcher>(async () => errorJson(502, { error: 'bad_gateway' }));
    const customServices = stubUpstreamServices({
      repo,
      fetcher: async (_upstream, opts) => (opts?.purpose === 'auxiliary' ? auxFetcher : mockFetcher),
    });

    const { answer, harness } = await runMessages({ customServices });
    expect(harness.errors).toEqual([]);
    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('local');
      expect(answer.outcome.error.status).toBe(502);
    }
  });

  test('sentinel passive observation: 400 org disabled surfaces verbatim AND flips state via detach', async () => {
    const upstreamBody = { error: { type: 'invalid_request_error', message: 'Organization has been disabled' } };
    mockFetcher.mockResolvedValueOnce(errorJson(400, upstreamBody));

    const { answer, harness } = await runMessages();
    expect(harness.errors).toEqual([]);
    expect(answer.http?.status).toBe(400);
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('upstream');
      expect(answer.outcome.error.body).toEqual(upstreamBody);
    }
    const account = currentState().accounts[0]!;
    expect(account.state).toBe('refresh_failed');
    expect(account.stateMessage).toMatch(/Organization has been disabled/);
    expect(account.accessToken).toBeNull();
  });

  test('sentinel passive observation: 403 org banned flips state via detach while unrelated 400 leaves state active', async () => {
    mockFetcher.mockResolvedValueOnce(errorJson(400, { error: { type: 'invalid_request_error', message: 'max_tokens too high' } }));
    const unrelated = await runMessages();
    expect(unrelated.answer.http?.status).toBe(400);
    expect(currentState().accounts[0]!.state).toBe('active');

    const bannedBody = { error: { type: 'permission_error', message: 'OAuth authentication is currently not allowed for this org' } };
    mockFetcher.mockResolvedValueOnce(errorJson(403, bannedBody));
    const banned = await runMessages();
    expect(banned.answer.http?.status).toBe(403);
    expect(currentState().accounts[0]!.state).toBe('refresh_failed');
    expect(currentState().accounts[0]!.stateMessage).toMatch(/banned from OAuth/);
  });

  test('detached quota persistence failure surfaces through waitUntil without replacing response', async () => {
    const boom = new Error('quota write failed');
    const failingRepo = stubUpstreamRuntimeRepo({
      upstreams: {
        getById: async () => ({ ...currentRecord, version: 1 }),
        saveState: async () => { throw boom; },
      },
    });
    const customServices = stubUpstreamServices({
      repo: failingRepo,
      fetcher: async () => mockFetcher,
    });

    const { answer, harness } = await runMessages({ customServices });
    expect(answer.outcome.kind).toBe('stream');
    expect(harness.errors).toEqual([boom]);
  });

  test('aborting request while OAuth refresh is in flight lets detached rotation finish persisting', async () => {
    seedAccount({ accessToken: null });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const auxFetcher = vi.fn<Fetcher>(async (_url, init) => {
      expect((init as RequestInit | undefined)?.signal).toBeUndefined();
      await refreshGate;
      return new Response(JSON.stringify({
        access_token: 'at_detached',
        refresh_token: 'rt_detached',
        token_type: 'Bearer',
        expires_in: 600,
        scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const customServices = stubUpstreamServices({
      repo,
      fetcher: async (_upstream, opts) => (opts?.purpose === 'auxiliary' ? auxFetcher : mockFetcher),
    });

    const harness = createTestHostScope();
    const call = harness.host.run(
      entry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model: sonnetUpstreamModel,
        payload: { body: minimalBody, anthropicBeta: [] },
      },
      { services: customServices },
    );

    await Promise.resolve();
    await Promise.resolve();
    harness.abort(new Error('client closed socket'));
    const answer = await call;
    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');

    releaseRefresh();
    harness.host.discard(call);
    harness.host.close();
    await harness.settle();

    expect(harness.errors).toEqual([]);
    expect(currentState().accounts[0]!.refreshToken).toBe('rt_detached');
    expect(currentState().accounts[0]!.accessToken?.token).toBe('at_detached');
  });

  test('malformed OAuth refresh response missing refresh_token returns ordinary local 502 error instead of panicking', async () => {
    seedAccount({ accessToken: null });
    mockFetcher.mockImplementation(async url => {
      expect(String(url)).toContain('/v1/oauth/token');
      return new Response(JSON.stringify({
        access_token: 'at_without_rt',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { answer, harness } = await runMessages();
    expect(answer.http).toBeNull();
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 502 },
    });
    expect(harness.errors).toEqual([]);
  });

  test('getModels and runScheduledTask thread explicit repo without global singleton', async () => {
    const modelsFetcher: Fetcher = async url => {
      expect(String(url)).toContain('/v1/models');
      return new Response(JSON.stringify({ data: API_MODELS }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const models = await claudeCodeUpstreamPlugin.getModels(currentRecord, {
      fetcher: modelsFetcher,
      repo,
    });
    expect(models.map(m => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(Array.isArray(models[0]!.enabledFlags)).toBe(true);

    const probeFetcher: Fetcher = async url => {
      expect(String(url)).toContain('/api/oauth/usage');
      return new Response(JSON.stringify({ five_hour: { utilization: 12 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    await claudeCodeUpstreamPlugin.runScheduledTask!(currentRecord, {
      fetcher: async () => probeFetcher,
      repo,
    });
    expect(currentState().accounts[0]!.usageProbeSnapshot).not.toBeNull();
    expect(recordedMetrics.some(m => m.name === 'quota.utilization' && m.labels.quota === 'five_hour' && m.value === 12)).toBe(true);
  });

  test('preserves undeclared response canary key across all bespoke stages', async () => {
    const canarySpace = withCanarySpace(upstreamOperationFacts<'anthropicMessages'>());
    const canaryEnding = canarySpace.defineStage({
      name: 'test:canary-ending',
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          [PIPELINE_CANARY_KEY]: required<unknown>(),
        },
      },
      execute: async () => withCanaryResponse({
        http: { status: 200, headers: [] as HttpHeaders, body: null, startedAt: Date.now() },
        outcome: { kind: 'error' as const, error: { body: 'ok', source: 'upstream' as const, status: 500 } },
      }, 'cc-canary-token'),
    });

    const composed = canarySpace.compose('test:cc-canary', {
      entry: upstreamEntrySlots<'anthropicMessages'>(),
      exit: withCanaryExit(upstreamExitSlots<'anthropicMessages'>()),
      stages: [shapeRequestStage, authorizeAndRetryStage, observeSentinelStage, observeQuotaStage, observeStreamStage],
      ending: canaryEnding,
    });

    const harness = createTestHostScope();
    const call = harness.host.run(
      asEntry(composed),
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model: sonnetUpstreamModel,
        payload: { body: minimalBody, anthropicBeta: [] },
      },
      { services: stubUpstreamServices({ repo, fetcher: async () => testFetcher }) },
    );
    const answer = await call;
    expect(answer[PIPELINE_CANARY_KEY]).toBe('cc-canary-token');
    harness.host.discard(call);
    harness.host.close();
    await harness.settle();
  });

  test('shares one /v1/oauth/token flight between data-plane anthropicMessages and control-plane getModels when data-plane aborts', async () => {
    currentRecord = makeRecord({ accounts: [{ ...baseAccount, accessToken: null }] });

    let oauthCalls = 0;
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });
    let modelsAuthHeader: string | null = null;

    const sharedFetcher: Fetcher = async (url, init) => {
      if (url.includes('/v1/oauth/token')) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return new Response(JSON.stringify({
          access_token: 'at_cc_rotated',
          refresh_token: 'rt_cc_v2',
          expires_in: 3600,
          scope: 'user:inference',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/v1/models')) {
        modelsAuthHeader = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ data: API_MODELS }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse();
    };

    const messagesEntry = entryForAnthropicMessagesPipeline(claudeCodeUpstreamPlugin.pipelines.anthropicMessages!);
    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      messagesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model: sonnetUpstreamModel,
        payload: { body: minimalBody, anthropicBeta: [] },
      },
      { services: stubUpstreamServices({ repo, fetcher: async () => sharedFetcher }) },
    );

    await oauthStarted;

    const cpModelsPromise = claudeCodeUpstreamPlugin.getModels(currentRecord, {
      fetcher: sharedFetcher,
      repo,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Abort data-plane call while control-plane getModels remains alive to receive the rotated token.
    harness.host.abort(dpCall, new Error('dp disconnected'));
    releaseOAuth();

    const [dpOutcome, models] = await Promise.all([dpCall, cpModelsPromise]);
    expect(oauthCalls).toBe(1);
    expect(dpOutcome.outcome.kind).toBe('error');
    expect(modelsAuthHeader).toBe('Bearer at_cc_rotated');
    expect(models.map(m => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(currentState().accounts[0]!.tokenKind === 'oauth' && currentState().accounts[0]!.refreshToken).toBe('rt_cc_v2');

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });

  test('aborting one waiter on shared /v1/oauth/token failure surfaces error to survivor without duplicate waitUntil errors', async () => {
    currentRecord = makeRecord({ accounts: [{ ...baseAccount, accessToken: null }] });

    let oauthCalls = 0;
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });

    const sharedFetcher: Fetcher = async url => {
      if (url.includes('/v1/oauth/token')) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return new Response('oauth backend unavailable', { status: 503 });
      }
      return sseResponse();
    };

    const messagesEntry = entryForAnthropicMessagesPipeline(claudeCodeUpstreamPlugin.pipelines.anthropicMessages!);
    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      messagesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model: sonnetUpstreamModel,
        payload: { body: minimalBody, anthropicBeta: [] },
      },
      { services: stubUpstreamServices({ repo, fetcher: async () => sharedFetcher }) },
    );

    await oauthStarted;

    const cpModelsPromise = claudeCodeUpstreamPlugin.getModels(currentRecord, {
      fetcher: sharedFetcher,
      repo,
    });
    await Promise.resolve();
    await Promise.resolve();

    harness.host.abort(dpCall, new Error('dp cancelled'));
    releaseOAuth();

    const [dpResult] = await Promise.all([
      dpCall,
      expect(cpModelsPromise).rejects.toThrow(/503/),
    ]);
    expect(oauthCalls).toBe(1);
    expect(dpResult.outcome.kind).toBe('error');

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });

  test('coalesces a data-plane 401 retry with a concurrent control-plane forced refresh onto one /v1/oauth/token flight', async () => {
    currentRecord = makeRecord({
      accounts: [{
        ...baseAccount,
        accessToken: {
          token: 'at_cc_stale_401',
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          refreshedAt: '2026-06-01T00:00:00.000Z',
        },
      }],
    });

    let oauthCalls = 0;
    let messagesCalls = 0;
    const seenMessagesAuth: Array<string | null> = [];
    let markOAuthStarted!: () => void;
    const oauthStarted = new Promise<void>(resolve => { markOAuthStarted = resolve; });
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });

    const sharedFetcher: Fetcher = async (url, init) => {
      if (url.includes('/v1/oauth/token')) {
        oauthCalls += 1;
        markOAuthStarted();
        await oauthGate;
        return new Response(JSON.stringify({
          access_token: 'at_cc_coalesced_401',
          refresh_token: 'rt_cc_v2',
          expires_in: 3600,
          scope: 'user:inference',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      messagesCalls += 1;
      seenMessagesAuth.push(new Headers(init?.headers).get('authorization'));
      if (messagesCalls === 1) {
        return new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'token expired' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse();
    };

    const messagesEntry = entryForAnthropicMessagesPipeline(claudeCodeUpstreamPlugin.pipelines.anthropicMessages!);
    const harness = createTestHostScope();
    const dpCall = harness.host.run(
      messagesEntry,
      {
        'http.headers': [],
        upstream: makeSnapshot(currentRecord),
        model: sonnetUpstreamModel,
        payload: { body: minimalBody, anthropicBeta: [] },
      },
      { services: stubUpstreamServices({ repo, fetcher: async () => sharedFetcher }) },
    );

    // Wait until DP receives 401 and starts its failedAccessToken refresh flight.
    await oauthStarted;

    // Concurrent control-plane forced refresh joins the exact same in-flight rotation.
    const cpForcedPromise = ensureClaudeCodeAccessToken({
      upstreamId: currentRecord.id,
      repo: repo.upstreams,
      fetcher: sharedFetcher,
      force: true,
    });
    await Promise.resolve();
    await Promise.resolve();

    releaseOAuth();

    const [dpResult, cpResult] = await Promise.all([dpCall, cpForcedPromise]);
    expect(oauthCalls).toBe(1);
    expect(messagesCalls).toBe(2);
    expect(seenMessagesAuth).toEqual(['Bearer at_cc_stale_401', 'Bearer at_cc_coalesced_401']);
    expect(cpResult.entry.token).toBe('at_cc_coalesced_401');
    expect(dpResult.outcome.kind).toBe('stream');
    if (dpResult.outcome.kind !== 'stream') throw new Error('expected stream');
    const collected = await collectManagedStream(harness.host, dpResult.outcome.stream);
    expect(collected.ok).toBe(true);

    harness.host.discard(dpCall);
    harness.host.close();
    await harness.settle();
    expect(harness.errors).toEqual([]);
  });

  test('logs claude_code_messages_stream_incomplete with request-id, cf-ray, and traceresponse when stream ends without message_stop', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const truncatedFetcher: Fetcher = async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_trunc","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
          ));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'request-id': 'req_abc123',
          'cf-ray': '8f1234567890abcd-SJC',
          traceresponse: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        },
      },
    );

    const { answer, streamEvents } = await runMessages({
      customServices: stubUpstreamServices({ repo, fetcher: async () => truncatedFetcher }),
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(streamEvents?.ok).toBe(false);

    const incompleteLogs = warnSpy.mock.calls
      .map(args => String(args[0]))
      .filter(line => line.startsWith('claude_code_messages_stream_incomplete '));
    expect(incompleteLogs).toHaveLength(1);
    expect(incompleteLogs[0]).toContain(`upstream_id=${upstreamId}`);
    expect(incompleteLogs[0]).toContain('model=claude-sonnet-4-5-20250929');
    expect(incompleteLogs[0]).toContain('request_id=req_abc123');
    expect(incompleteLogs[0]).toContain('cf_ray=8f1234567890abcd-SJC');
    expect(incompleteLogs[0]).toContain('trace_response=00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(incompleteLogs[0]).toContain('terminal_event=null');
    expect(incompleteLogs[0]).toContain('raw_sse_frames=1');
  });

  test('logs claude_code_messages_stream_incomplete with cf-ray and traceresponse on mid-stream transport error, and stays silent on complete or wire-error streams', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const transportErrorFetcher: Fetcher = async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_err","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
          ));
          controller.error(new Error('socket reset mid-stream'));
        },
      }),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cf-ray': '9a0000000000ffff-NRT',
          traceresponse: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
        },
      },
    );

    const transportFailure = await runMessages({
      customServices: stubUpstreamServices({ repo, fetcher: async () => transportErrorFetcher }),
    });
    expect(transportFailure.streamEvents?.ok).toBe(false);
    const transportLogs = warnSpy.mock.calls
      .map(args => String(args[0]))
      .filter(line => line.startsWith('claude_code_messages_stream_incomplete '));
    expect(transportLogs).toHaveLength(1);
    expect(transportLogs[0]).toContain('cf_ray=9a0000000000ffff-NRT');
    expect(transportLogs[0]).toContain('trace_response=00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    expect(transportLogs[0]).toContain('socket reset mid-stream');

    warnSpy.mockClear();

    // Complete stream ending with message_stop must not emit stream_incomplete.
    const completeFetcher: Fetcher = async () => sseResponse({
      'cf-ray': '1111111111111111-SJC',
      traceresponse: '00-11111111111111111111111111111111-2222222222222222-01',
    });
    const complete = await runMessages({
      customServices: stubUpstreamServices({ repo, fetcher: async () => completeFetcher }),
    });
    expect(complete.streamEvents?.ok).toBe(true);
    expect(warnSpy.mock.calls.some(args => String(args[0]).startsWith('claude_code_messages_stream_incomplete'))).toBe(false);

    // Clean upstream SSE error event is a terminal wire event and must not emit stream_incomplete.
    const wireErrorFetcher: Fetcher = async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
          ));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cf-ray': '2222222222222222-SJC',
        },
      },
    );
    const wireError = await runMessages({
      customServices: stubUpstreamServices({ repo, fetcher: async () => wireErrorFetcher }),
    });
    expect(wireError.streamEvents?.ok).toBe(false);
    expect(warnSpy.mock.calls.some(args => String(args[0]).startsWith('claude_code_messages_stream_incomplete'))).toBe(false);
  });

  test('logs claude_code_messages_stream_incomplete when event: error carries malformed JSON', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const malformedErrorFetcher: Fetcher = async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_bad_err","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n'
            + 'event: error\ndata: {broken\n\n',
          ));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'request-id': 'req_malformed_err',
          'cf-ray': '3333333333333333-SJC',
          traceresponse: '00-33333333333333333333333333333333-4444444444444444-01',
        },
      },
    );

    const malformed = await runMessages({
      customServices: stubUpstreamServices({ repo, fetcher: async () => malformedErrorFetcher }),
    });
    expect(malformed.streamEvents?.ok).toBe(false);

    const logs = warnSpy.mock.calls
      .map(args => String(args[0]))
      .filter(line => line.startsWith('claude_code_messages_stream_incomplete '));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('request_id=req_malformed_err');
    expect(logs[0]).toContain('cf_ray=3333333333333333-SJC');
    expect(logs[0]).toContain('trace_response=00-33333333333333333333333333333333-4444444444444444-01');
    expect(logs[0]).toContain('terminal_event=null');
    expect(logs[0]).toContain('raw_sse_frames=1');
  });
});
