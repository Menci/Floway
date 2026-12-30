import { test } from 'vitest';

import { CLAUDE_AGENT_USER_AGENT, clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { copilotAnthropicMessagesPipeline } from '../../../../src/pipelines/chat/anthropic-messages/index.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  assertEquals,
  jsonResponse,
  runPipeline,
  sseResponse,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

const copilotSnapshot = () => stubUpstreamSnapshot({
  id: 'up_copilot_chain',
  kind: 'copilot',
  version: 1,
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_chain_test',
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
});

const copilotRepo = (snapshot = copilotSnapshot()) => stubUpstreamRuntimeRepo({
  upstreams: {
    getById: async () => ({
      id: snapshot.id,
      kind: 'copilot',
      name: 'Copilot chain',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-03-15T00:00:00.000Z',
      updatedAt: '2026-03-15T00:00:00.000Z',
      state: null,
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 210,
      config: snapshot.config,
      version: snapshot.version,
    }),
    saveState: async () => {},
  },
});

const sseEvent = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

test('Claude Code SDK compact request preserves x-initiator: agent, overrides x-interaction-type with messages-proxy, omits copilot-integration-id, and threads x-interaction-id', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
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
    await runPipeline(
      copilotAnthropicMessagesPipeline,
      {
        upstream: snapshot,
        model,
        payload: {
          max_tokens: 10,
          metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
          messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
        },
        anthropicBeta: [],
      },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const _item of host.open(res.response.value.body)) {
            // drain
          }
        },
      },
    );
  });

  if (capturedHeaders === undefined) throw new Error('expected /v1/messages request');
  assertEquals(capturedHeaders.get('x-initiator'), 'agent');
  assertEquals(capturedHeaders.get('x-interaction-type'), 'messages-proxy');
  assertEquals(capturedHeaders.get('openai-intent'), 'messages-proxy');
  assertEquals(capturedHeaders.get('user-agent'), CLAUDE_AGENT_USER_AGENT);
  assertEquals(capturedHeaders.get('copilot-integration-id'), null);
  assertEquals(capturedHeaders.get('x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');
});

test('fused stream transform restores omitted thinking display and stamps usage.speed=fast in one pass', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'claude-opus-4-7',
    upstreamModelId: 'claude-opus-4-7',
    endpoints: { anthropicMessages: {} },
    upstreamData: {
      rawModels: [
        { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'] },
        { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
      ],
    },
  });

  let sentBody: Record<string, unknown> | undefined;
  const observedEvents: AnthropicMessagesStreamEventEx[] = [];
  await withMockedFetch(async request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') {
      return jsonResponse({ token: 'tok-chain', expires_at: 4_102_444_800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
    }
    if (url.pathname === '/v1/messages') {
      sentBody = (await request.json()) as Record<string, unknown>;
      return sseResponse(
        sseEvent('message_start', {
          type: 'message_start',
          message: {
            container: null, diagnostics: null, stop_details: null,
            id: 'msg_1', type: 'message', role: 'assistant', content: [],
            model: 'claude-opus-4.7-fast', stop_reason: null, stop_sequence: null,
            usage: { cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, output_tokens_details: null, server_tool_use: null, service_tier: null, input_tokens: 5, output_tokens: 0 },
          },
        })
        + sseEvent('content_block_start', {
          type: 'content_block_start', index: 0,
          content_block: { type: 'thinking', thinking: 'summary prefix', signature: '' },
        })
        + sseEvent('content_block_delta', {
          type: 'content_block_delta', index: 0,
          delta: { type: 'thinking_delta', thinking: 'summary body' },
        })
        + sseEvent('content_block_delta', {
          type: 'content_block_delta', index: 0,
          delta: { type: 'signature_delta', signature: 'sig_exact' },
        })
        + sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 })
        + sseEvent('message_stop', { type: 'message_stop' }),
      );
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    await runPipeline(
      copilotAnthropicMessagesPipeline,
      {
        upstream: snapshot,
        model,
        payload: {
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'adaptive' },
          speed: 'fast',
        },
        anthropicBeta: [],
      },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok');
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) observedEvents.push(item.value);
          }
        },
      },
    );
  });

  assertEquals((sentBody?.thinking as { display?: string } | undefined)?.display, 'summarized');
  assertEquals('speed' in (sentBody ?? {}), false);
  const start = observedEvents.find(e => e.type === 'message_start');
  if (start?.type !== 'message_start') throw new Error('expected message_start');
  assertEquals(start.message.usage.speed, 'fast');
  const thinkingStart = observedEvents.find(e => e.type === 'content_block_start');
  assertEquals(thinkingStart, {
    type: 'content_block_start', index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  });
  assertEquals(observedEvents.some(e => e.type === 'content_block_delta' && e.delta.type === 'thinking_delta'), false);
  assertEquals(observedEvents.some(e => e.type === 'content_block_delta' && e.delta.type === 'signature_delta' && e.delta.signature === 'sig_exact'), true);
});

test('Fast Mode pre-check scopes strictly to anthropicMessages-capable variants', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'custom-anthropic-model',
    upstreamModelId: 'custom-anthropic-model',
    endpoints: { anthropicMessages: {} },
    upstreamData: {
      rawModels: [
        { id: 'custom-anthropic-model', supported_endpoints: ['/v1/messages'] },
        // Only supports /responses, NOT /v1/messages -> must not satisfy anthropicMessages Fast Mode.
        { id: 'custom-anthropic-model-fast', supported_endpoints: ['/responses'] },
      ],
    },
  });

  const { response } = await runPipeline(
    copilotAnthropicMessagesPipeline,
    {
      upstream: snapshot,
      model,
      payload: {
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
        speed: 'fast',
      },
      anthropicBeta: [],
    },
    stubCopilotServices({
      http: { fetcher: () => () => { throw new Error('must not dial network'); } },
      repo,
    }),
  );

  assertEquals(response['outbound.dialStartedAt'], undefined);
  assertEquals(response.response, {
    ok: false,
    error: {
      kind: 'protocol',
      head: { status: 400, headers: [] },
      error: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: "'custom-anthropic-model' does not support the `speed` parameter.",
        },
      },
    },
  });
});

test('Copilot /v1/messages pipeline strips both safeguards body field and dangerous-tool-use beta header', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'claude-sonnet-4-6',
    upstreamModelId: 'claude-sonnet-4-6',
    endpoints: { anthropicMessages: {} },
    upstreamData: { rawModels: [{ id: 'claude-sonnet-4.6', supported_endpoints: ['/v1/messages'] }] },
  });

  let sentHeaders: Headers | undefined;
  let sentBody: Record<string, unknown> | undefined;
  await withMockedFetch(async request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') {
      return jsonResponse({ token: 'tok-chain', expires_at: 4_102_444_800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
    }
    if (url.pathname === '/v1/messages') {
      sentHeaders = new Headers(request.headers);
      sentBody = (await request.json()) as Record<string, unknown>;
      return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    await runPipeline(
      copilotAnthropicMessagesPipeline,
      {
        upstream: snapshot,
        model,
        payload: {
          max_tokens: 64,
          messages: [{ role: 'user', content: 'run ls' }],
          safeguards: [{ type: 'dangerous_tool_use', classifier_context: { v: 1, permission_mode: 'auto' } }],
        } as AnthropicMessagesPayload,
        anthropicBeta: ['dangerous-tool-use-2026-09-03', 'interleaved-thinking-2025-05-14'],
      },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const _item of host.open(res.response.value.body)) {
            // drain
          }
        },
      },
    );
  });

  if (sentHeaders === undefined || sentBody === undefined) throw new Error('expected /v1/messages request');
  assertEquals(sentHeaders.get('anthropic-beta'), 'interleaved-thinking-2025-05-14');
  assertEquals('safeguards' in sentBody, false);
});
