import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { buildClaudeCodeCatalog, type ClaudeCodeApiModel } from '../src/models.ts';
import { readClaudeCodeMetricResetAt } from '../src/quota-reset.ts';
import { claudeCodeUpstreamRegistration } from '../src/registration.ts';
import { directFetcher } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import { readJsonRequest, runPipeline, testFetcher } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS, stubUpstreamServices } from '@floway-dev/upstream/testing';
import { parseClaudeCodeQuotaHeaders, type ClaudeCodeAccessTokenEntry, type ClaudeCodeAccountCredential, type ClaudeCodeUpstreamState } from '@floway-dev/upstream-claude-code-shared';

const upstreamId = 'up_cc_provider';

type WireAnthropicMessagesPayload = AnthropicMessagesPayload & {
  model: string;
  system: AnthropicMessagesTextBlockParam[];
  metadata: { user_id: string };
};

const API_MODELS: ClaudeCodeApiModel[] = [
  { id: 'claude-sonnet-4-5-20250929', display_name: 'Claude Sonnet 4.5', max_input_tokens: 1_000_000 },
];
const sonnetUpstreamModel = buildClaudeCodeCatalog(API_MODELS, STUB_UPSTREAM_OPTIONS)
  .find(m => m.id === 'claude-sonnet-4-5')!;

const activeAccount: ClaudeCodeAccountCredential = {
  accountUuid: 'acc-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_cached',
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    refreshedAt: new Date(Date.now() - 60 * 1000).toISOString(),
  } as ClaudeCodeAccessTokenEntry,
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
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

let currentRecord: UpstreamRecord & { version: number };
let runtimeRepo: UpstreamRuntimeRepo;

beforeEach(() => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...currentRecord }),
      saveState: async (_id, mutate) => {
        currentRecord = { ...currentRecord, state: mutate(currentRecord.state, currentRecord.version) };
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

test('uses the newest observation for each Claude Code reset window', () => {
  const fiveHour = '2026-11-24T14:00:00.000Z';
  const weekly = '2026-11-28T20:00:00.000Z';
  const record = makeRecord({
    accounts: [{
      ...activeAccount,
      quotaSnapshot: {
        fetchedAt: 1,
        data: parseClaudeCodeQuotaHeaders(new Headers({
          'anthropic-ratelimit-unified-5h-reset': String(Date.parse(fiveHour) / 1000),
          'anthropic-ratelimit-unified-7d-reset': String(Date.parse(weekly) / 1000),
        })),
      },
      usageProbeSnapshot: {
        fetchedAt: 2,
        data: {
          five_hour: { utilization: 50, resets_at: null },
          seven_day_sonnet: { utilization: 20, resets_at: weekly },
        },
      },
    }],
  });
  const nextReset = (quota: string) => readClaudeCodeMetricResetAt(record, { name: 'quota.utilization', labels: { quota } });
  expect(nextReset('five_hour')).toBeNull();
  expect(nextReset('seven_day')).toBe(weekly);
  expect(nextReset('seven_day_sonnet')).toBe(weekly);
  expect(nextReset('extra_usage')).toBeNull();
});

const sseResponse = (): Response => new Response(
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"id":"x","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5-20250929","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'));
      c.enqueue(new TextEncoder().encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
      c.close();
    },
  }),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

const runMessages = async (args: {
  readonly headers: HttpHeaders;
  readonly body: AnthropicMessagesPayload;
  readonly anthropicBeta: readonly string[];
}): Promise<void> => {
  await runPipeline(
    claudeCodeUpstreamRegistration.pipelines.anthropicMessages!,
    {
      'inbound.http.headers': args.headers,
      upstream: toUpstreamSnapshot(currentRecord),
      model: sonnetUpstreamModel,
      payload: args.body,
      anthropicBeta: args.anthropicBeta,
    },
    stubUpstreamServices({ http: { fetcher: () => testFetcher }, repo: runtimeRepo }),
    {
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) {
            // Drain stream to completion.
          }
        }
      },
    },
  );
};

describe('claudeCodeUpstreamRegistration', () => {
  test('getModels fetches /v1/models and emits resolved UpstreamOptionValues', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      data: API_MODELS,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const models = await claudeCodeUpstreamRegistration.getModels(currentRecord, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe('claude-sonnet-4-5');
    expect(models[0]!.upstreamModelId).toBe('claude-sonnet-4-5-20250929');
    expect(models[0]!.options.anthropicMessagesStripBillingAttribution).toBe(false);
  });

  test('unshaped request runs the re-mimicry path (3-block system, pinned UA, metadata.user_id)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());

    await runMessages({
      headers: [],
      body: { max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
      anthropicBeta: [],
    });

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const wireHeaders = new Headers(init.headers);
    expect(wireHeaders.get('user-agent')).toMatch(/^claude-cli\//);
    expect(wireHeaders.get('x-stainless-runtime-version')).toBe('v26.12.1');
    expect(wireHeaders.get('x-stainless-helper-method')).toBeNull();
    expect(wireHeaders.get('anthropic-beta')?.split(',')).toContain('oauth-2025-04-20');

    const body = await readJsonRequest(init) as WireAnthropicMessagesPayload;
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system).toHaveLength(3);
    expect(body.system[0].text).toMatch(/^x-anthropic-billing-header:/);
    expect(body.system[0].cache_control).toBeUndefined();
    expect(body.system[1].text).toMatch(/^You are Claude Code/);
    expect(body.system[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(body.system[2].cache_control).toEqual({ type: 'ephemeral' });
    expect(typeof body.metadata.user_id).toBe('string');
    expect(body.metadata.user_id.startsWith('{')).toBe(true);
    const parsedUserId = JSON.parse(body.metadata.user_id) as { session_id: string };
    expect(wireHeaders.get('x-claude-code-session-id')).toBe(parsedUserId.session_id);
  });

  test('shaped request preserves caller-supplied system + allowlisted headers (mimicry skipped)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());

    const userId = JSON.stringify({ device_id: 'd'.repeat(32), account_uuid: '', session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    await runMessages({
      headers: [
        ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
        ['x-app', 'cli'],
        ['anthropic-version', '2023-06-01'],
        ['x-unlisted-noise', 'should-be-dropped'],
      ],
      body: {
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
        system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
        metadata: { user_id: userId },
      },
      anthropicBeta: ['oauth-2025-04-20'],
    });

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const body = await readJsonRequest(init) as WireAnthropicMessagesPayload;
    expect(body.system).toHaveLength(1);
    expect(body.system[0].text).toMatch(/^You are Claude Code/);
    expect(body.metadata.user_id).toBe(userId);

    const wireHeaders = new Headers(init.headers);
    expect(wireHeaders.get('user-agent')).toBe('claude-cli/2.1.280 (external, cli)');
    expect(wireHeaders.get('x-app')).toBe('cli');
    expect(wireHeaders.get('anthropic-beta')).toBe('oauth-2025-04-20');
    expect(wireHeaders.get('anthropic-version')).toBe('2023-06-01');
    expect(wireHeaders.get('x-unlisted-noise')).toBeNull();
    expect(wireHeaders.get('authorization')).toBe('Bearer at_cached');
  });
});
