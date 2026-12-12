import { expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIChatCompletionsPipeline } from '../../../../src/pipelines/chat/openai-chat-completions/index.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import type { Result } from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  assert,
  assertEquals,
  jsonResponse,
  runPipeline,
  sseResponse,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import type { OperationStreamError } from '@floway-dev/upstream';
import {
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const baseChunk = (overrides: Partial<OpenAIChatCompletionsStreamEvent>): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'test-model',
  choices: [],
  ...overrides,
});

const copilotSnapshot = () => stubUpstreamSnapshot({
  id: 'up_copilot_chat',
  kind: 'copilot',
  version: 1,
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_chat_test',
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
});

const copilotRepo = (snapshot = copilotSnapshot()) => stubUpstreamRuntimeRepo({
  upstreams: {
    getById: async () => ({
      id: snapshot.id,
      kind: 'copilot',
      name: 'Copilot chat',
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

const tokenResponse = () => jsonResponse({
  token: 'tok-chat',
  expires_at: 4_102_444_800,
  refresh_in: 3600,
  endpoints: { api: 'https://api.individual.githubcopilot.com' },
});

test('splits Gemini assistant content before attaching copilot_cache_control markers on the wire', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'copilot/gemini-4-neon',
    upstreamModelId: 'gemini-4-neon',
    endpoints: { openaiChatCompletions: {} },
    upstreamData: { rawModels: [{ id: 'gemini-4-neon', supported_endpoints: ['/chat/completions'] }] },
  });

  let sentBody: Record<string, unknown> | undefined;
  let sentInitiator: string | null = null;
  await withMockedFetch(async request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') return tokenResponse();
    if (url.pathname === '/chat/completions') {
      sentBody = (await request.json()) as Record<string, unknown>;
      sentInitiator = request.headers.get('x-initiator');
      return sseResponse('data: [DONE]\n\n');
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    const toolCall = {
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'check_job', arguments: '{}' },
    };
    await runPipeline(
      copilotOpenAIChatCompletionsPipeline,
      {
        upstream: snapshot,
        model,
        payload: {
          messages: [
            { role: 'user', content: 'Check the job' },
            {
              role: 'assistant',
              content: 'Progress update.',
              tool_calls: [toolCall],
              reasoning_opaque: 'opaque-sig',
            } as OpenAIChatCompletionsAssistantMessageEx,
            { role: 'tool', tool_call_id: 'call_1', content: '{"status":"running"}' },
          ],
        },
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

  const messages = sentBody?.messages as Array<Record<string, unknown>>;
  expect(messages).toHaveLength(4);
  expect(messages[1]).toEqual({
    role: 'assistant',
    content: 'Progress update.',
    copilot_cache_control: { type: 'ephemeral' },
  });
  expect(messages[2]).toEqual({
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'check_job', arguments: '{}' } }],
    reasoning_opaque: 'opaque-sig',
  });
  assertEquals(sentInitiator, 'agent');
});

test('aborts with terminal incomplete stream Err on >20 consecutive whitespace and tracks (choice.index, toolCall.index) independently', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'gpt-test',
    upstreamModelId: 'gpt-test',
    endpoints: { openaiChatCompletions: {} },
    upstreamData: { rawModels: [{ id: 'gpt-test', supported_endpoints: ['/chat/completions'] }] },
  });

  const maxAllowed = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE);
  const parallelChoicesSse =
    `data: ${JSON.stringify(baseChunk({
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'a', arguments: maxAllowed } }] }, finish_reason: null },
        { index: 1, delta: { tool_calls: [{ index: 0, id: 'call_b', type: 'function', function: { name: 'b', arguments: maxAllowed } }] }, finish_reason: null },
      ],
    }))}\n\ndata: [DONE]\n\n`;

  const overflowSse =
    `data: ${JSON.stringify(baseChunk({
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'noop', arguments: '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1) } }] }, finish_reason: null },
      ],
    }))}\n\ndata: ${JSON.stringify(baseChunk({
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '\n\n\n' } }] }, finish_reason: null },
      ],
    }))}\n\ndata: [DONE]\n\n`;

  let call = 0;
  await withMockedFetch(request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') return tokenResponse();
    if (url.pathname === '/chat/completions') {
      call += 1;
      return sseResponse(call === 1 ? parallelChoicesSse : overflowSse);
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    // 1. Two parallel choices both with toolCall.index=0 at threshold MUST NOT collide or abort.
    const okEvents: Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>[] = [];
    await runPipeline(
      copilotOpenAIChatCompletionsPipeline,
      { upstream: snapshot, model, payload: { messages: [{ role: 'user', content: 'hi' }], n: 2 } },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok');
          for await (const item of host.open(res.response.value.body)) okEvents.push(item);
        },
      },
    );
    assertEquals(okEvents.length, 1);
    assert(okEvents[0]?.ok === true);

    // 2. Exceeding threshold yields terminal incomplete stream Err and stops delivery.
    const errEvents: Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>[] = [];
    await runPipeline(
      copilotOpenAIChatCompletionsPipeline,
      { upstream: snapshot, model, payload: { messages: [{ role: 'user', content: 'hi' }] } },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok');
          for await (const item of host.open(res.response.value.body)) errEvents.push(item);
        },
      },
    );
    assertEquals(errEvents.length, 1);
    const first = errEvents[0];
    assert(first !== undefined && !first.ok);
    if (!first.ok) assertEquals(first.error.kind, 'incomplete');
  });
});
