import { test } from 'vitest';

import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
  sseResponse,
} from '../../../../test-utils/app.ts';
import { flushBackground } from '../../../../test-utils/background-tracker.ts';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals, withMockedFetch } from '@floway-dev/test-utils';

const makeOpenAIChatCompletionsEvents = (): readonly OpenAIChatCompletionsStreamEvent[] => [
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 1, model: 'test-model',
    choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
  },
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 1, model: 'test-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  },
];

const makeNativeGeminiEvents = (): readonly GeminiGenerateContentStreamEvent[] => [
  { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hello' }] } }] },
  {
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: ' world' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    modelVersion: 'gemini-3-flash',
  },
];

const registerUpstream = async (
  repo: Awaited<ReturnType<typeof setupAppTest>>['repo'],
  options: {
    id: string;
    baseUrl: string;
    sortOrder?: number;
    endpoints: ModelEndpoints;
    upstreamModelId?: string;
    publicModelId?: string;
  },
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: options.id,
    name: options.id,
    sortOrder: options.sortOrder ?? 1,
    config: {
      baseUrl: options.baseUrl,
      ingressHeadersRules: [],
      apiKey: 'sk-test',
      endpoints: {},
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  }), {
    manualModels: [{
      upstreamModelId: options.upstreamModelId ?? 'test-model',
      ...(options.publicModelId !== undefined ? { publicModelId: options.publicModelId } : {}),
      kind: 'chat',
      endpoints: options.endpoints,
    }],
  });
};

test.each(['generateContent', 'streamGenerateContent'])('POST %s maps a native Google RPC error before responding', async action => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_gemini',
    baseUrl: 'https://gemini.example.com',
    endpoints: { geminiGenerateContent: {} },
  });
  const body = { error: { code: 412, status: 'FAILED_PRECONDITION', message: 'account is not ready' } };

  await withMockedFetch(
    () => Response.json(body, { status: 400, headers: { 'request-id': 'req-google-rpc' } }),
    async () => {
      const response = await requestAppWithWarmModels(`/v1beta/models/test-model:${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });

      assertEquals(response.status, 412);
      assertEquals(response.headers.get('request-id'), 'req-google-rpc');
      assertEquals(await response.json(), body);
    },
  );
  await flushBackground();
});

test('POST /v1beta/models/:model:countTokens preserves an upstream 204 without a body', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_messages',
    baseUrl: 'https://messages.example.com',
    endpoints: { anthropicMessages: {} },
  });

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/messages/count_tokens') {
        return new Response(null, { status: 204, headers: { 'request-id': 'req-no-count' } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/test-model:countTokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });

      assertEquals(response.status, 204);
      assertEquals(response.headers.get('request-id'), 'req-no-count');
      assertEquals(response.body, null);
    },
  );
  await flushBackground();
});

test('POST /v1beta/models/:model:countTokens accepts the generateContentRequest envelope shape', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_messages',
    baseUrl: 'https://messages.example.com',
    endpoints: { anthropicMessages: {} },
  });

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/messages/count_tokens') {
        return new Response(JSON.stringify({ total_tokens: 7 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/test-model:countTokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({
          generateContentRequest: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
        }),
      });

      assertEquals(response.status, 200);
      assertEquals(await response.json(), { totalTokens: 7 });
    },
  );
  await flushBackground();
});

test('countTokens rejects an unsupported translation input locally without dialing or recording upstream performance', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_count_first',
    baseUrl: 'https://first.example.com',
    sortOrder: 1,
    endpoints: { anthropicMessages: {} },
  });
  await registerUpstream(repo, {
    id: 'up_count_last',
    baseUrl: 'https://last.example.com',
    sortOrder: 2,
    endpoints: { anthropicMessages: {} },
  });
  let upstreamCalls = 0;

  await withMockedFetch(
    request => {
      upstreamCalls++;
      throw new Error(`Unsupported input must fail before the upstream call: ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/test-model:countTokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'AQID' } }] }] }),
      });

      assertEquals(response.status, 400);
      const body = await response.json() as { error: { status: string } };
      assertEquals(body.error.status, 'INVALID_ARGUMENT');
      assertEquals(upstreamCalls, 0);
    },
  );
  await flushBackground();
  assertEquals(await repo.performance.listAll(), []);
});

test('generateContent retries a translation input failure and records the successful candidate', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_messages',
    baseUrl: 'https://messages.example.com',
    sortOrder: 1,
    endpoints: { anthropicMessages: {} },
  });
  await registerUpstream(repo, {
    id: 'up_chat',
    baseUrl: 'https://chat.example.com',
    sortOrder: 2,
    endpoints: { openaiChatCompletions: {} },
  });
  let messagesCalls = 0;
  let chatCalls = 0;

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'messages.example.com') {
        messagesCalls++;
        throw new Error('Unsupported input must fail before the upstream call');
      }
      if (url.hostname === 'chat.example.com' && url.pathname === '/v1/chat/completions') {
        chatCalls++;
        return sseResponse([
          ...makeOpenAIChatCompletionsEvents().map(data => ({ data: data as unknown as Record<string, unknown> })),
          { data: '[DONE]' },
        ]);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/test-model:generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'AQID' } }] }] }),
      });

      assertEquals(response.status, 200);
      const body = await response.json() as { candidates: unknown[] };
      assertEquals(body.candidates.length, 1);
      assertEquals(messagesCalls, 0);
      assertEquals(chatCalls, 1);
    },
  );

  await flushBackground();
  const rows = await repo.performance.listAll();
  assertEquals(rows.map(row => ({ upstream: row.upstream, requests: row.requests, errors: row.errorsNoOutput })), [
    { upstream: 'up_chat', requests: 1, errors: 0 },
  ]);
});

test('POST /v1beta/models/models/:model:generateContent accepts the models/ prefix in the path id', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_chat',
    baseUrl: 'https://chat.example.com',
    endpoints: { openaiChatCompletions: {} },
    upstreamModelId: 'raw-model',
    publicModelId: 'test-model',
  });
  let resolvedModel: unknown;

  await withMockedFetch(
    async request => {
      if (new URL(request.url).pathname === '/v1/chat/completions') {
        resolvedModel = (await request.json() as { model?: unknown }).model;
        return sseResponse([
          ...makeOpenAIChatCompletionsEvents().map(data => ({ data: data as unknown as Record<string, unknown> })),
          { data: '[DONE]' },
        ]);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/models/test-model:generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });

      assertEquals(response.status, 200);
      assertEquals(resolvedModel, 'raw-model');
    },
  );
  await flushBackground();
});

test('a native Gemini upstream is reached without translation and streams its own frames', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerUpstream(repo, {
    id: 'up_gemini',
    baseUrl: 'https://gemini.example.com',
    endpoints: { geminiGenerateContent: {} },
  });
  const nativeEvents = makeNativeGeminiEvents();

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1beta/models/test-model:streamGenerateContent') {
        const body = nativeEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-goog-request-id': 'r1' },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/models/test-model:streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      });

      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type')?.split(';')[0], 'text/event-stream');
      assertEquals(response.headers.get('x-goog-request-id'), 'r1');
      const text = await response.text();
      assertEquals(text.includes(`data: ${JSON.stringify(nativeEvents[0])}`), true);
      assertEquals(text.includes('"finishReason":"STOP"'), true);
      assertEquals(text.includes('[DONE]'), false);
    },
  );
  await flushBackground();
});
