import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { buildClaudeCodeCatalog, type ClaudeCodeApiModel } from '../src/models.ts';
import type { ClaudeCodeAccessTokenEntry, ClaudeCodeAccountCredential, ClaudeCodeUpstreamState } from '../src/state.ts';
import { claudeCodeUpstreamPlugin } from '../src/upstream.ts';
import { directFetcher } from '@floway-dev/http';
import { compile, createHostScope, type HttpHeaders } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import { readJsonRequest, testFetcher } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type FlagId,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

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

const makeRecord = (state: ClaudeCodeUpstreamState): UpstreamRecord => ({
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
});

let currentRecord: UpstreamRecord;
let runtimeRepo: UpstreamRuntimeRepo;

beforeEach(() => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount }] });
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...currentRecord, version: 1 }),
      saveState: async (_id, mutate) => {
        currentRecord = { ...currentRecord, state: mutate(currentRecord.state, 1) };
      },
    },
  };
});

afterEach(() => vi.restoreAllMocks());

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
  const compiled = compile(claudeCodeUpstreamPlugin.pipelines.anthropicMessages!);
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
  });
  const call = host.run(compiled, {
    'inbound.headers': args.headers,
    upstream: toUpstreamSnapshot(currentRecord),
    model: sonnetUpstreamModel,
    payload: { body: args.body, anthropicBeta: args.anthropicBeta },
  }, stubUpstreamServices({ fetcher: () => testFetcher, repo: runtimeRepo }));
  try {
    const res = await call;
    if (res.response.ok) {
      for await (const _item of host.open(res.response.value)) {
        // Drain stream to completion.
      }
    }
  } finally {
    host.cancel(call);
    host.close();
  }
  await Promise.allSettled(bg);
};

describe('claudeCodeUpstreamPlugin', () => {
  test('getModels fetches /v1/models and emits readonly FlagId[] enabledFlags', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      data: API_MODELS,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const models = await claudeCodeUpstreamPlugin.getModels(currentRecord, {
      fetcher: directFetcher,
      repo: runtimeRepo,
    });
    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe('claude-sonnet-4-5');
    expect(models[0]!.upstreamModelId).toBe('claude-sonnet-4-5-20250929');
    expect(Array.isArray(models[0]!.enabledFlags)).toBe(true);
  });

  test('unshaped request runs the re-mimicry path (3-block system, pinned UA, metadata.user_id)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());

    await runMessages({
      headers: [],
      body: { model: 'claude-sonnet-4-5', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
      anthropicBeta: [],
    });

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const wireHeaders = new Headers(init.headers);
    expect(wireHeaders.get('user-agent')).toMatch(/^claude-cli\//);
    expect(wireHeaders.get('anthropic-beta')).toBeTruthy();

    const body = await readJsonRequest(init) as WireAnthropicMessagesPayload;
    expect(Array.isArray(body.system)).toBe(true);
    expect(body.system).toHaveLength(3);
    expect(body.system[0].text).toMatch(/^x-anthropic-billing-header:/);
    expect(body.system[1].text).toMatch(/^You are Claude Code/);
    expect(body.system[2].cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    expect(typeof body.metadata.user_id).toBe('string');
    expect(body.metadata.user_id.startsWith('{')).toBe(true);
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
        model: 'claude-sonnet-4-5',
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
