import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import * as mimicry from '../../src/pipelines/chat/anthropic-messages/lib/mimicry.ts';
import { claudeCodePipelines } from '../../src/pipelines/index.ts';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeQuotaSnapshotEntry,
  ClaudeCodeUpstreamState,
} from '../../src/state.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import {
  readJsonRequest,
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  testFetcher,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type HttpCaptureRequest,
  type UpstreamModel,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_e2e';

const sonnetModel = stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  display_name: 'Sonnet',
  endpoints: { anthropicMessages: {} },
  upstreamData: { upstreamModelId: 'claude-sonnet-4-5-20250929' },
});

const freshAccessTokenEntry: ClaudeCodeAccessTokenEntry = {
  token: 'at_cached',
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  refreshedAt: new Date(Date.now() - 60 * 1000).toISOString(),
};

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: freshAccessTokenEntry,
  quotaSnapshot: null,
  usageProbeSnapshot: null,
};

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'CC',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', accountUuid: 'acc-1', organizationUuid: null, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }] },
  state,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

let currentRecord: UpstreamRecord & { version: number };
let getByIdSpy: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['upstreams']['getById']>>;
let runtimeRepo: UpstreamRuntimeRepo;

const currentState = (): ClaudeCodeUpstreamState => currentRecord.state as ClaudeCodeUpstreamState;
const readQuotaEntry = (): ClaudeCodeQuotaSnapshotEntry | null => currentState().accounts[0].quotaSnapshot;

const seedAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): void => {
  const account = { ...activeAccount, ...overrides } as ClaudeCodeAccountCredential;
  currentRecord = makeRecord({ accounts: [account] });
};

beforeEach(() => {
  vi.useRealTimers();
  seedAccount();
  getByIdSpy = vi.fn(async () => ({ ...currentRecord }));
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: getByIdSpy,
      saveState: async (_id, mutate) => {
        currentRecord = { ...currentRecord, state: mutate(currentRecord.state, currentRecord.version) };
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const sseResponse = (status = 200, extraHeaders: Record<string, string> = {}): Response => new Response(
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"id":"x","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'));
      c.enqueue(new TextEncoder().encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
      c.close();
    },
  }),
  {
    status,
    headers: {
      'content-type': 'text/event-stream',
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-5h-reset': '1781805000',
      'anthropic-ratelimit-unified-5h-utilization': '0.0',
      ...extraHeaders,
    },
  },
);

const errorJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extraHeaders } });

const runMessages = async (args: {
  readonly model?: UpstreamModel;
  readonly headers?: HttpHeaders;
  readonly body?: Partial<AnthropicMessagesPayload>;
  readonly anthropicBeta?: readonly string[];
  readonly capturedRequests?: HttpCaptureRequest[];
} = {}): Promise<{
  readonly response: UpstreamPipelineResponse<'anthropicMessages'>;
  readonly events: AnthropicMessagesStreamEventEx[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}> => {
  const model = args.model ?? sonnetModel;
  const payload: AnthropicMessagesPayload = {
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    ...args.body,
  };
  const events: AnthropicMessagesStreamEventEx[] = [];
  const capture = args.capturedRequests === undefined
    ? undefined
    : (request: HttpCaptureRequest) => {
        args.capturedRequests!.push(request);
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      };

  const result = await runPipeline(
    claudeCodePipelines.anthropicMessages,
    {
      'inbound.http.headers': args.headers ?? [],
      upstream: toUpstreamSnapshot(currentRecord),
      model,
      payload,
      anthropicBeta: args.anthropicBeta ?? [],
    },
    stubUpstreamServices({
      http: {
        fetcher: () => testFetcher,
        ...(capture === undefined ? {} : { capture }),
      },
      repo: runtimeRepo,
    }),
    {
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) {
            if (!item.ok) throw new Error(`Stream error: ${JSON.stringify(item.error)}`);
            events.push(item.value);
          }
        }
      },
    },
  );

  return { response: result.response, events, background: result.background };
};

describe('Claude Code composed anthropicMessages pipeline', () => {
  test('forces stream:true and stamps dated upstreamModelId on the wire', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const { response, events } = await runMessages({ body: { stream: false } });

    expect(response.response.ok).toBe(true);
    expect(events.map(e => e.type)).toEqual(['message_start', 'message_stop']);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages?beta=true');
    const wireBody = await readJsonRequest(init as RequestInit) as Record<string, unknown>;
    expect(wireBody.stream).toBe(true);
    expect(wireBody.model).toBe('claude-sonnet-4-5-20250929');
    expect(readQuotaEntry()?.data.status).toBe('allowed');
  });

  test('shaped request filters inbound headers via allowlist and forwards genuine CC fingerprint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const userId = JSON.stringify({ device_id: 'd'.repeat(32), account_uuid: '', session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });

    await runMessages({
      headers: [
        ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
        ['x-app', 'cli'],
        ['anthropic-version', '2023-06-01'],
        ['x-stainless-package-version', '0.112.1'],
        ['x-claude-code-session-id', 'sess-abc'],
        ['x-client-request-id', 'req-xyz'],
        ['x-forwarded-for', '198.51.100.1'],
        ['x-custom-drop', 'secret'],
      ],
      anthropicBeta: ['oauth-2025-04-20', 'claude-code-20250219'],
      body: {
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
      },
    });

    const wireHeaders = new Headers((fetchSpy.mock.calls[0]![1] as RequestInit).headers);
    expect(wireHeaders.get('authorization')).toBe('Bearer at_cached');
    expect(wireHeaders.get('user-agent')).toBe('claude-cli/2.1.280 (external, cli)');
    expect(wireHeaders.get('x-app')).toBe('cli');
    expect(wireHeaders.get('anthropic-version')).toBe('2023-06-01');
    expect(wireHeaders.get('anthropic-beta')).toBe('oauth-2025-04-20,claude-code-20250219');
    expect(wireHeaders.get('x-stainless-package-version')).toBe('0.112.1');
    expect(wireHeaders.get('x-claude-code-session-id')).toBe('sess-abc');
    expect(wireHeaders.get('x-client-request-id')).toBe('req-xyz');
    expect(wireHeaders.get('content-type')).toBe('application/json');
    expect(wireHeaders.get('x-forwarded-for')).toBeNull();
    expect(wireHeaders.get('x-custom-drop')).toBeNull();
  });

  test('Haiku probe checks wire req.model.upstreamModelId even when public alias omits haiku', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const aliasedHaiku = stubUpstreamModel({
      id: 'fast-alias',
      upstreamModelId: 'claude-haiku-4-5-20251001',
      endpoints: { anthropicMessages: {} },
    });

    await runMessages({
      model: aliasedHaiku,
      headers: [
        ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
        ['x-app', 'cli'],
        ['anthropic-version', '2023-06-01'],
      ],
      anthropicBeta: ['oauth-2025-04-20'],
      body: { max_tokens: 1, messages: [{ role: 'user', content: 'quota' }] },
    });

    const wireBody = await readJsonRequest(fetchSpy.mock.calls[0]![1] as RequestInit) as Record<string, unknown>;
    expect(wireBody.model).toBe('claude-haiku-4-5-20251001');
    expect(wireBody.system).toBeUndefined();
  });

  test('Fable per-model 429 blocks only Fable while sibling models keep dispatching', async () => {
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
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-disabled-reason': 'out_of_credits',
      'retry-after': String(6 * 24 * 60 * 60),
    };
    const fableModel = stubUpstreamModel({
      ...sonnetModel,
      id: 'public-fable-alias',
      upstreamModelId: 'claude-fable-5-1',
      upstreamData: { upstreamModelId: 'claude-fable-5-1' },
    });
    const upstreamBody = { error: { type: 'rate_limit_error', message: 'Fable weekly allowance exhausted' } };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(429, upstreamBody, quotaHeaders));

    const first = await runMessages({ model: fableModel });
    expect(first.response['outbound.http.head'].ok).toBe(true);
    if (first.response['outbound.http.head'].ok) {
      expect(first.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(first.response['outbound.http.head'].value.headers, 'retry-after')).toBe(quotaHeaders['retry-after']);
    }
    expect(first.response.response.ok).toBe(false);
    if (!first.response.response.ok) {
      expect(first.response.response.error).toEqual({
        kind: 'raw',
        body: { kind: 'json', value: upstreamBody },
      });
    }
    expect(readQuotaEntry()).toMatchObject({
      modelId: 'claude-fable-5-1',
      data: { status: 'rejected', representativeClaim: 'seven_day_overage_included' },
    });

    const again = await runMessages({ model: fableModel });
    expect(again.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(again.response['outbound.http.head'].ok).toBe(true);
    if (again.response['outbound.http.head'].ok) {
      expect(again.response['outbound.http.head'].value.status).toBe(429);
    }
    expect(again.response.response.ok).toBe(false);
    if (!again.response.response.ok) {
      expect(again.response.response.error.kind).toBe('protocol');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    for (const modelId of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']) {
      fetchSpy.mockResolvedValueOnce(sseResponse(200, {}));
      const sibling = stubUpstreamModel({
        ...sonnetModel,
        id: modelId,
        upstreamModelId: modelId,
        upstreamData: { upstreamModelId: modelId },
      });
      const res = await runMessages({ model: sibling });
      expect(res.response.response.ok).toBe(true);
      const wireBody = await readJsonRequest(fetchSpy.mock.calls.at(-1)![1] as RequestInit) as Record<string, unknown>;
      expect(wireBody.model).toBe(modelId);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  test('cached-token 401 refreshes via raw fetcher (zero dump capture of /v1/oauth/token) and retries end-to-end', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(errorJson(401, { error: { type: 'authentication_error', message: 'expired' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'at_new',
        refresh_token: 'rt_v2',
        expires_in: 600,
        scope: 'user:inference',
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(sseResponse());

    const capturedRequests: HttpCaptureRequest[] = [];
    const { response } = await runMessages({ capturedRequests });
    expect(response.response.ok).toBe(true);
    expect(currentState().accounts[0].accessToken?.token).toBe('at_new');
    expect(currentState().accounts[0].refreshToken).toBe('rt_v2');
    // Only the two `/v1/messages` calls enter HTTP capture; `/v1/oauth/token` never does.
    expect(capturedRequests.map(r => r.url)).toEqual([
      'https://api.anthropic.com/v1/messages?beta=true',
      'https://api.anthropic.com/v1/messages?beta=true',
    ]);
  });

  test('400 organization disabled sentinel surfaces verbatim AND flips state via detach', async () => {
    const upstreamBody = { error: { type: 'invalid_request_error', message: 'organization has been disabled' } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(400, upstreamBody));

    const { response } = await runMessages();
    expect(response['outbound.http.head'].ok).toBe(true);
    if (response['outbound.http.head'].ok) {
      expect(response['outbound.http.head'].value.status).toBe(400);
    }
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error).toEqual({
        kind: 'raw',
        body: { kind: 'json', value: upstreamBody },
      });
    }
    const account = currentState().accounts[0];
    expect(account.state).toBe('refresh_failed');
    expect(account.stateMessage).toMatch(/organization has been disabled/);
    expect(account.accessToken).toBeNull();
  });

  test('OAuth /v1/oauth/token 429 + Retry-After returns failover-eligible raw OperationError end-to-end', async () => {
    seedAccount({ accessToken: null });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(429, { error: 'rate_limit_error' }, { 'retry-after': '120' }));

    const { response } = await runMessages();
    expect(typeof response['outbound.http.dialStartedAt']).toBe('number');
    expect(response['outbound.http.head'].ok).toBe(true);
    if (response['outbound.http.head'].ok) {
      expect(response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(response['outbound.http.head'].value.headers, 'retry-after')).toBe('120');
    }
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error).toEqual({
        kind: 'raw',
        body: { kind: 'json', value: { error: 'rate_limit_error' } },
      });
    }
    expect(currentState().accounts[0].state).toBe('active');
  });

  test('incomplete stream logs request_id, cf_ray, and trace_response from upstream response headers', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const truncatedSse = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_trunc","type":"message","role":"assistant","content":[],"model":"claude-sonnet-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(truncatedSse, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'request-id': 'req_diag_123',
        'cf-ray': '8abc123-SJC',
        traceresponse: '00-traceid-spanid-01',
      },
    }));

    const { response, events } = await runMessages();
    expect(response.response.ok).toBe(true);
    expect(events.map(event => event.type)).toEqual(['message_start']);

    const incompleteLog = warnSpy.mock.calls
      .map(call => String(call[0]))
      .find(line => line.startsWith('claude_code_messages_stream_incomplete '));
    expect(incompleteLog).toBeDefined();
    expect(incompleteLog).toContain('request_id=req_diag_123');
    expect(incompleteLog).toContain('cf_ray=8abc123-SJC');
    expect(incompleteLog).toContain('trace_response=00-traceid-spanid-01');
  });

  test('performs strictly 1 DB read on hot path and runs mimicry once across 401 retry with identical body', async () => {
    const mimicrySpy = vi.spyOn(mimicry, 'applyClaudeCodeMimicry');
    const bodies: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('/v1/oauth/token')) {
        return new Response(JSON.stringify({
          access_token: 'at_new',
          refresh_token: 'rt_v2',
          expires_in: 600,
          scope: 'user:inference',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      bodies.push(await new Response(init?.body).text());
      if (bodies.length === 1) {
        return errorJson(401, { error: { type: 'authentication_error', message: 'expired' } });
      }
      return sseResponse();
    });

    const { response } = await runMessages();
    expect(response.response.ok).toBe(true);
    expect(mimicrySpy).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);

    getByIdSpy.mockClear();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const hot = await runMessages();
    expect(hot.response.response.ok).toBe(true);
    expect(getByIdSpy).toHaveBeenCalledTimes(1);
  });

  test('preflight 503 and cached-quota 429 gates short-circuit before mimicry', async () => {
    const mimicrySpy = vi.spyOn(mimicry, 'applyClaudeCodeMimicry');
    seedAccount({ state: 'session_terminated', stateMessage: 'revoked' });

    const inactive = await runMessages();
    expect(mimicrySpy).not.toHaveBeenCalled();
    expect(inactive.response['outbound.http.head'].ok).toBe(true);
    if (inactive.response['outbound.http.head'].ok) {
      expect(inactive.response['outbound.http.head'].value.status).toBe(503);
    }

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
    const limited = await runMessages();
    expect(mimicrySpy).not.toHaveBeenCalled();
    expect(limited.response['outbound.http.head'].ok).toBe(true);
    if (limited.response['outbound.http.head'].ok) {
      expect(limited.response['outbound.http.head'].value.status).toBe(429);
    }
  });
});
