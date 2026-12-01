import { test } from 'vitest';

import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
  sseResponse,
} from '../../../../test-utils/app.ts';
import { flushBackground } from '../../../../test-utils/background-tracker.ts';
import { HttpTransportError } from '@floway-dev/http';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { assert, assertEquals, withMockedFetch } from '@floway-dev/test-utils';

const makeAnthropicMessagesEvents = (): readonly AnthropicMessagesStreamEventEx[] => [
  {
    type: 'message_start',
    message: {
      container: null, diagnostics: null, stop_details: null,
      id: 'msg_http',
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'test-model',
      stop_reason: null,
      stop_sequence: null,
      usage: { cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, output_tokens_details: null, server_tool_use: null, service_tier: null, input_tokens: 4, output_tokens: 0 },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { citations: null, type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { container: null, stop_details: null, stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: 1 } },
  { type: 'message_stop' },
];

const anthropicSse = (events: readonly AnthropicMessagesStreamEventEx[] = makeAnthropicMessagesEvents()): Response =>
  sseResponse(events.map(event => ({ event: event.type, data: event as unknown as Record<string, unknown> })));

const registerAnthropicUpstream = async (
  repo: Awaited<ReturnType<typeof setupAppTest>>['repo'],
  id = 'up_messages',
  baseUrl = 'https://messages.example.com',
  sortOrder = 1,
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id,
    name: id,
    sortOrder,
    config: {
      baseUrl,
      ingressHeadersRules: [],
      apiKey: 'sk-anthropic',
      endpoints: {},
      modelsFetch: { enabled: false, authStyle: 'x-api-key' },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'test-model',
      kind: 'chat',
      endpoints: { anthropicMessages: {} },
    }],
  });
};

test('POST /v1/messages returns a single JSON body when stream is omitted', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerAnthropicUpstream(repo);

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/messages') return anthropicSse();
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'test-model', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] }),
      });

      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type')?.split(';')[0], 'application/json');
      const body = await response.json() as { role: string; content: unknown };
      assertEquals(body.role, 'assistant');
    },
  );
  await flushBackground();
});

test('POST /v1/messages answers the Claude Code model-validation probe without calling the upstream', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerAnthropicUpstream(repo);
  let upstreamCalls = 0;

  await withMockedFetch(
    request => {
      upstreamCalls++;
      throw new Error(`the probe reached the upstream: ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey.key,
          'user-agent': 'claude-cli/2.1.226 (external, cli)',
        },
        body: JSON.stringify({
          model: 'test-model',
          max_tokens: 1,
          system: [{ citations: null, type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
          messages: [{ role: 'user', content: [{ citations: null, type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }] }],
          metadata: { user_id: 'user_0_account__session_0' },
        }),
      });

      assertEquals(response.status, 200);
      const body = await response.json() as { model: string; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };
      assertEquals(body.model, 'test-model');
      assertEquals(body.stop_reason, 'max_tokens');
      assertEquals(body.usage.input_tokens, 0);
      assertEquals(body.usage.output_tokens, 0);
      assertEquals(upstreamCalls, 0);
    },
  );

  await flushBackground();
  assertEquals(await repo.usage.listAll(), []);
  assertEquals(await repo.performance.listAll(), []);
});

test('POST /v1/messages rejects body anthropic_beta with a 400 before routing', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();

  const response = await requestAppWithWarmModels('/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
    body: JSON.stringify({
      model: 'test-model',
      max_tokens: 32,
      anthropic_beta: ['something'],
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });

  assertEquals(response.status, 400);
  const body = await response.json() as { error: { param: string; type: string } };
  assertEquals(body.error.param, 'anthropic_beta');
  assertEquals(body.error.type, 'invalid_request_error');
});

test('POST /v1/messages/count_tokens forwards an upstream rate limit and retry hint unchanged', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerAnthropicUpstream(repo);
  const body = '{"error":{"type":"rate_limit_error","message":"wait"}}';
  let upstreamCalls = 0;

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/messages/count_tokens') {
        upstreamCalls++;
        return new Response(body, {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '17', 'request-id': 'req-count', 'set-cookie': 'private=1' },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages/count_tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }] }),
      });

      assertEquals(upstreamCalls, 1);
      assertEquals(response.status, 429);
      assertEquals(response.headers.get('retry-after'), '17');
      assertEquals(response.headers.get('request-id'), 'req-count');
      assertEquals(response.headers.get('set-cookie'), null);
      assertEquals(await response.text(), body);
    },
  );
  await flushBackground();
});

test('POST /v1/messages does not switch upstreams after the response stream opens and breaks', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await registerAnthropicUpstream(repo, 'first', 'https://first.example.com', 1);
  await registerAnthropicUpstream(repo, 'second', 'https://second.example.com', 2);

  let secondCalls = 0;
  const firstEvent = makeAnthropicMessagesEvents()[0]!;
  const encoder = new TextEncoder();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'first.example.com' && url.pathname === '/v1/messages') {
        let emitted = false;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!emitted) {
              emitted = true;
              controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify(firstEvent)}\n\n`));
            } else {
              controller.error(new HttpTransportError(new Error('connection reset after message_start')));
            }
          },
        }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.hostname === 'second.example.com') {
        secondCalls++;
        return anthropicSse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'test-model', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hello' }] }),
      });

      const body = await response.text();
      assertEquals(response.status, 200);
      assert(body.includes('event: message_start'));
      assert(body.includes('event: error'));
      assert(body.includes('connection reset after message_start'));
      assertEquals(secondCalls, 0);
    },
  );

  await flushBackground();
  const [perf] = await repo.performance.listAll();
  assertEquals(perf?.upstream, 'first');
  assertEquals(perf?.errorsNoOutput, 1);
});
