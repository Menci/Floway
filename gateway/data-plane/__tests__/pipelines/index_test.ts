import { expect, test } from 'vitest';

import {
  buildCustomUpstreamRecord,
  flushAsyncWork,
  requestAppWithWarmModels,
  setupAppTest,
  sseAnthropicMessagesResponse,
  sseOpenAIChatCompletionsResponse,
  sseOpenAIResponsesResponse,
  sseResponse,
} from '../test-utils/app.ts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const chatCompletionFixture = (model: string, text: string, promptTokens: number, completionTokens: number) =>
  sseOpenAIChatCompletionsResponse({
    id: 'chatcmpl_e2e',
    object: 'chat.completion',
    created: 1_700_000_000,
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text },
      finish_reason: 'stop',
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });

test('assembled data plane serves native /v1/messages and omits dump response.upstream on native turns', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumps = installDumpStubs(initDumpStore, initDumpBroker);
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_anthropic',
    name: 'Anthropic Custom',
    sortOrder: 1,
    config: {
      baseUrl: 'https://anthropic.example.com',
      apiKey: 'sk-ant',
      ingressHeadersRules: [],
      endpoints: { anthropicMessages: {} },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'claude-sonnet-4-6' }] });
      }
      if (url.pathname === '/v1/messages') {
        return sseAnthropicMessagesResponse({
          id: 'msg_e2e',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'hello native anthropic' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 5 },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.key,
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 64,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { content: Array<{ type: string; text?: string }> };
      expect(body.content.find(block => block.type === 'text')?.text).toBe('hello native anthropic');
      await flushAsyncWork();
    },
  );

  expect(dumps.stored).toHaveLength(1);
  expect(dumps.stored[0]!.record.meta.targetApi).toBeNull();
  expect(dumps.stored[0]!.record.response.upstream).toBeUndefined();
  const usageRows = await repo.usage.listAll();
  expect(usageRows).toHaveLength(1);
  expect(usageRows[0]!.requests).toBe(1);
});

test('assembled data plane translates /v1/messages through /v1/chat/completions and records dump response.upstream', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumps = installDumpStubs(initDumpStore, initDumpBroker);
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_openai_chat',
    name: 'OpenAI Chat Custom',
    sortOrder: 1,
    config: {
      baseUrl: 'https://chat.example.com',
      apiKey: 'sk-chat',
      ingressHeadersRules: [],
      endpoints: { openaiChatCompletions: {} },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'gpt-4.1' }] });
      }
      if (url.pathname === '/v1/chat/completions') {
        return chatCompletionFixture('gpt-4.1', 'translated hello', 9, 4);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.key,
        },
        body: JSON.stringify({
          model: 'gpt-4.1',
          max_tokens: 64,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { content: Array<{ type: string; text?: string }> };
      expect(body.content.find(block => block.type === 'text')?.text).toBe('translated hello');
      await flushAsyncWork();
    },
  );

  expect(dumps.stored).toHaveLength(1);
  expect(dumps.stored[0]!.record.meta.targetApi).toBe('openaiChatCompletions');
  expect(dumps.stored[0]!.record.response.upstream).toBeDefined();
});

test('assembled data plane serves Gemini generateContent and unknown action 404', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_gemini_via_chat',
    name: 'Chat Provider',
    sortOrder: 1,
    config: {
      baseUrl: 'https://gemini-target.example.com',
      apiKey: 'sk-gem',
      ingressHeadersRules: [],
      endpoints: { openaiChatCompletions: {} },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'gemini-2.5-pro' }] });
      }
      if (url.pathname === '/v1/chat/completions') {
        return chatCompletionFixture('gemini-2.5-pro', 'gemini via chat', 7, 3);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const generated = await requestAppWithWarmModels('/v1beta/models/gemini-2.5-pro:generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        }),
      });
      expect(generated.status).toBe(200);
      const body = await generated.json() as {
        candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
      };
      expect(body.candidates[0]?.content.parts[0]?.text).toBe('gemini via chat');

      const unknown = await requestAppWithWarmModels('/v1beta/models/gemini-2.5-pro:unknownAction', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.key },
        body: JSON.stringify({}),
      });
      expect(unknown.status).toBe(404);
      await flushAsyncWork();
    },
  );
});

test('assembled data plane serves /v1/chat/completions via /v1/responses and settles mid-stream errors on performance', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_responses',
    name: 'Responses Custom',
    sortOrder: 1,
    config: {
      baseUrl: 'https://responses.example.com',
      apiKey: 'sk-resp',
      ingressHeadersRules: [],
      endpoints: { openaiResponses: {} },
    },
  }));

  let callCount = 0;
  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'gpt-5' }] });
      }
      if (url.pathname === '/v1/responses') {
        callCount += 1;
        if (callCount === 1) {
          return sseOpenAIResponsesResponse({
            id: 'resp_e2e_1',
            object: 'response',
            created_at: 1_700_000_000,
            model: 'gpt-5',
            status: 'completed',
            output: [{
              id: 'msg_1',
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'hello via responses', annotations: [] }],
            }],
            output_text: 'hello via responses',
            error: null,
            incomplete_details: null,
            usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
          });
        }
        return sseResponse([
          {
            event: 'response.created',
            data: {
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: 'resp_truncated',
                object: 'response',
                model: 'gpt-5',
                status: 'in_progress',
                output: [],
                error: null,
                incomplete_details: null,
              },
            },
          },
        ]);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const okResponse = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey.key}`,
        },
        body: JSON.stringify({
          model: 'gpt-5',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(okResponse.status).toBe(200);
      const okBody = await okResponse.json() as { choices: Array<{ message: { content: string } }> };
      expect(okBody.choices[0]?.message.content).toBe('hello via responses');

      const truncatedStream = await requestAppWithWarmModels('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey.key}`,
        },
        body: JSON.stringify({
          model: 'gpt-5',
          stream: true,
          messages: [{ role: 'user', content: 'hi again' }],
        }),
      });
      expect(truncatedStream.status).toBe(200);
      const text = await truncatedStream.text();
      expect(text).toContain('"error"');
      await flushAsyncWork();
    },
  );

  const perfRows = await repo.performance.listAll();
  expect(perfRows).toHaveLength(1);
  expect(perfRows[0]!.requests).toBe(2);
  expect(perfRows[0]!.ttftSamplesOk).toBe(1);
  expect(perfRows[0]!.errorsNoOutput).toBe(1);
});

test('assembled data plane serves /v1/responses/compact via shim fallback when upstream lacks /responses/compact', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_compact_chat',
    name: 'Compact Target',
    sortOrder: 1,
    config: {
      baseUrl: 'https://compact.example.com',
      apiKey: 'sk-compact',
      ingressHeadersRules: [],
      endpoints: { openaiChatCompletions: {} },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'gpt-5-compact' }] });
      }
      if (url.pathname === '/v1/chat/completions') {
        return chatCompletionFixture('gpt-5-compact', 'Compacted summary text.', 20, 8);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/responses/compact', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey.key}`,
        },
        body: JSON.stringify({
          model: 'gpt-5-compact',
          input: [{ type: 'message', role: 'user', content: 'long conversation' }],
        }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { object: string; output: unknown[] };
      expect(body.object).toBe('response.compaction');
      expect(body.output.length).toBeGreaterThan(0);
      await flushAsyncWork();
    },
  );
});
