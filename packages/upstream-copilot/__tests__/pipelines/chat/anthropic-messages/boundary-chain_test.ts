import { test } from 'vitest';

import { CLAUDE_AGENT_USER_AGENT, clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { copilotUpstreamPlugin } from '../../../../src/index.ts';
import { compile, createHostScope } from '@floway-dev/pipeline';
import { assertEquals, jsonResponse, sseResponse, testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamRuntimeRepo, stubUpstreamServices } from '@floway-dev/upstream/testing';

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

test('Claude Code SDK compact request: Claude-agent overrides compact intent, strips copilot-integration-id, and threads x-interaction-id', async () => {
  clearInProcessCopilotTokenCache();
  const upstream: UpstreamRecord = {
    id: 'up_copilot_chain',
    kind: 'copilot',
    name: 'Copilot chain',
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
    config: {
      githubHost: 'github.com',
      githubToken: 'ghu_chain_test',
      user: { id: 1, login: 'tester', name: null, avatar_url: '' },
    },
  };
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...upstream, version: 1 }),
      saveState: async () => {},
    },
  });
  const model = stubUpstreamModel({
    id: 'claude-test',
    upstreamModelId: 'claude-test',
    endpoints: { anthropicMessages: {} },
    upstreamData: { rawModels: [{ id: 'claude-test', supported_endpoints: ['/v1/messages'] }] },
  });

  let capturedHeaders: Headers | undefined;
  await withMockedFetch(request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') {
      return jsonResponse({ token: 'tok-chain', expires_at: 4_102_444_800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
    }
    if (url.pathname === '/v1/messages') {
      capturedHeaders = new Headers(request.headers);
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    const compiled = compile(copilotUpstreamPlugin.pipelines.anthropicMessages!);
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(compiled, {
      'inbound.headers': [['x-inbound-client', 'must-not-forward']],
      upstream: toUpstreamSnapshot(upstream),
      model,
      payload: {
        body: {
          model: 'claude-test',
          max_tokens: 10,
          metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
          messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
        },
        anthropicBeta: [],
      },
    }, stubUpstreamServices({ fetcher: () => testFetcher, repo }));
    try {
      const res = await call;
      if (res.response.ok) {
        for await (const _item of host.open(res.response.value)) {
          // drain
        }
      }
    } finally {
      host.cancel(call);
      host.close();
    }
    await Promise.allSettled(bg);
  });

  if (capturedHeaders === undefined) throw new Error('expected /v1/messages request');
  // Compact set `x-initiator: agent` early; createSetInitiatorHeaderStage runs later
  // and re-derives x-initiator from the final last-message structure.
  assertEquals(capturedHeaders.get('x-initiator'), 'user');
  // Claude-agent overrides compact's conversation-compaction intent.
  assertEquals(capturedHeaders.get('x-interaction-type'), 'messages-proxy');
  assertEquals(capturedHeaders.get('openai-intent'), 'messages-proxy');
  assertEquals(capturedHeaders.get('user-agent'), CLAUDE_AGENT_USER_AGENT);
  // Empty-string sentinel deleted the base `copilot-integration-id` header.
  assertEquals(capturedHeaders.get('copilot-integration-id'), null);
  // Fresh outbound headers never forward inbound client headers.
  assertEquals(capturedHeaders.get('x-inbound-client'), null);
  // SHA-256-then-UUIDv4 of 'sess-1' (matches caozhiyuan's getUUID).
  assertEquals(capturedHeaders.get('x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');
});
