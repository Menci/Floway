import { test } from 'vitest';

import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
  sseResponse,
} from '../../../../test-utils/app.ts';
import { flushBackground } from '../../../../test-utils/background-tracker.ts';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { assert, assertEquals, withMockedFetch } from '@floway-dev/test-utils';

const makeOpenAIChatCompletionsEvents = (): readonly OpenAIChatCompletionsStreamEvent[] => [
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  },
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
  },
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  },
  {
    id: 'chatcmpl_http', object: 'chat.completion.chunk', created: 0, model: 'test-model',
    choices: [],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  },
];

const chatSse = (events: readonly OpenAIChatCompletionsStreamEvent[] = makeOpenAIChatCompletionsEvents()): Response =>
  sseResponse([
    ...events.map(event => ({ data: event as unknown as Record<string, unknown> })),
    { data: '[DONE]' },
  ]);

const registerChatUpstream = async (
  repo: Awaited<ReturnType<typeof setupAppTest>>['repo'],
  id = 'up_chat',
  baseUrl = 'https://chat.example.com',
  sortOrder = 1,
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id,
    name: id,
    sortOrder,
    config: {
      baseUrl,
      ingressHeadersRules: [],
      apiKey: 'sk-chat',
      endpoints: {},
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'test-model',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
    }],
  });
};

test.each(['prompt_cache_options', 'user'] as const)('POST /v1/chat/completions rejects a null %s', async field => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();

  const response = await requestAppWithWarmModels('/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }], [field]: null }),
  });

  assertEquals(response.status, 400);
  assertEquals((await response.json() as { error: { param: string; type: string; code: null } }).error, {
    message: `Invalid '${field}': expected ${field === 'user' ? 'a string' : 'an object'} when present.`,
    type: 'invalid_request_error',
    param: field,
    code: null,
  });
});

test('client-carried opaque state restores the exact preferred candidate on the next turn', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerChatUpstream(repo, 'up-a', 'https://a.example.com', 1);
  await registerChatUpstream(repo, 'up-b', 'https://b.example.com', 2);

  const observedBodies: Array<{ messages?: Array<{ reasoning_opaque?: string }> }> = [];
  let callsA = 0;
  let callsB = 0;

  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'a.example.com' && url.pathname === '/v1/chat/completions') {
        callsA++;
        observedBodies.push(await request.json() as { messages?: Array<{ reasoning_opaque?: string }> });
        const turn = observedBodies.length;
        return chatSse([
          {
            id: `chatcmpl_affinity_${turn}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: 'test-model',
            choices: [{ index: 0, delta: { content: `turn ${turn}`, ...(turn === 1 ? { reasoning_opaque: 'opaque-a' } : {}) }, finish_reason: null }],
          },
          {
            id: `chatcmpl_affinity_${turn}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: 'test-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ]);
      }
      if (url.hostname === 'b.example.com') {
        callsB++;
        throw new Error('affinity should have reordered candidate A before B');
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const first = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'first' }] }),
      });
      assertEquals(first.status, 200);
      const firstBody = await first.json() as { choices: Array<{ message: { content: string; reasoning_opaque: string } }> };
      const assistant = firstBody.choices[0].message;
      assert(assistant.reasoning_opaque !== 'opaque-a');

      await registerChatUpstream(repo, 'up-b', 'https://b.example.com', 1);
      await registerChatUpstream(repo, 'up-a', 'https://a.example.com', 2);

      const second = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({
          model: 'test-model',
          messages: [
            { role: 'user', content: 'first' },
            assistant,
            { role: 'user', content: 'continue' },
          ],
        }),
      });

      assertEquals(second.status, 200);
      assertEquals(callsB, 0);
      assertEquals(callsA, 2);
      assertEquals(observedBodies[1].messages?.[1].reasoning_opaque, 'opaque-a');
    },
  );
  await flushBackground();
});

test.each([false, true])('POST /v1/chat/completions emits the usage-only chunk only when stream_options.include_usage is set (%s)', async includeUsage => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerChatUpstream(repo);

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/chat/completions') return chatSse();
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({
          model: 'test-model',
          stream: true,
          ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });

      assertEquals(response.status, 200);
      const body = await response.text();
      assertEquals(body.includes('"choices":[]'), includeUsage);
    },
  );
  await flushBackground();
});

test('POST /v1/chat/completions stamps TTFT on a streamed record', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  await registerChatUpstream(repo);
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/chat/completions') return chatSse();
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
      });

      assertEquals(response.status, 200);
      await response.text();
    },
  );

  await flushBackground();
  assertEquals(dumpStubs.stored.length, 1);
  const meta = dumpStubs.stored[0]!.record.meta;
  assert(meta.ttftMs !== null && meta.ttftMs !== undefined && meta.ttftMs >= 0);
});
