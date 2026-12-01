import { test, vi } from 'vitest';

import { TEST_OPENAI_RESPONSES_RETENTION_SECONDS } from './test-policy.ts';
import { missingRequiredCompactionKeys, responseOnlyKeysAdded } from './test-required-resource-keys.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
  sseResponse,
} from '../../../../test-utils/app.ts';
import { flushBackground } from '../../../../test-utils/background-tracker.ts';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals, assertStringIncludes, withMockedFetch } from '@floway-dev/test-utils';

const makeOpenAIResponsesResult = (id = 'resp_test'): OpenAIResponsesResultEx => ({
  id,
  object: 'response',
  model: 'test-model',
  status: 'completed',
  output: [{
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'hi', annotations: [] }],
  }],
  error: null,
  incomplete_details: null,
});

const responsesSse = (id = 'resp_test'): Response =>
  sseResponse([
    ...openaiResponsesResultToEvents(makeOpenAIResponsesResult(id)).map(frame => ({
      event: frame.event.type,
      data: frame.event as unknown as Record<string, unknown>,
    })),
    { data: '[DONE]' },
  ]);

const setupResponsesApp = async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.apiKeys.save({ ...apiKey, openaiResponsesRetentionSeconds: TEST_OPENAI_RESPONSES_RETENTION_SECONDS });
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id: 'up_responses',
    name: 'Responses Provider',
    sortOrder: 1,
    flagOverrides: { 'openai-responses-compact-shim': false },
    config: {
      baseUrl: 'https://responses.example.com',
      ingressHeadersRules: [],
      apiKey: 'sk-responses',
      endpoints: {},
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'test-model',
      kind: 'chat',
      endpoints: { openaiResponses: {} },
    }],
  });

  const post = (body: Record<string, unknown>, path = '/v1/responses', headers: Record<string, string> = {}) =>
    requestAppWithWarmModels(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key, ...headers },
      body: JSON.stringify(body),
    });

  return { repo, post };
};

test('Responses Lite input items keep their position and metadata across HTTP continuation', async () => {
  const { post } = await setupResponsesApp();
  const input = [
    { type: 'additional_tools', role: 'developer', id: 'at_lite', tools: [{ type: 'namespace', name: 'functions', description: '', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] }] },
    { type: 'message', role: 'developer', id: 'msg_base', content: [{ type: 'input_text', text: 'Caller base instructions' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] } },
    { type: 'message', role: 'user', content: 'First turn' },
  ];
  const bodies: Array<Omit<CanonicalOpenAIResponsesPayload, 'model'>> = [];

  await withMockedFetch(
    async request => {
      if (new URL(request.url).pathname === '/v1/responses') {
        bodies.push(await request.json() as Omit<CanonicalOpenAIResponsesPayload, 'model'>);
        return responsesSse(`resp_lite_${bodies.length}`);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const send = async (body: Record<string, unknown>): Promise<OpenAIResponsesResultEx> => {
        const response = await post(
          { model: 'test-model', store: true, ...body },
          '/v1/responses',
          { 'x-openai-internal-codex-responses-lite': 'true' },
        );
        assertEquals(response.status, 200);
        return await response.json() as OpenAIResponsesResultEx;
      };

      const first = await send({ input });
      await send({ previous_response_id: first.id, input: [{ role: 'user', content: 'Second turn' }] });
    },
  );
  await flushBackground();

  assertEquals(bodies[0]?.input, input);
  assertEquals(bodies[0]?.tools, undefined);
  assertEquals(bodies[0]?.instructions, undefined);
  assertEquals(bodies[1]?.input.slice(0, input.length), input);
  assertEquals(bodies[1]?.tools, undefined);
  assertEquals(bodies[1]?.instructions, undefined);
});

test('POST /v1/responses streams a successful SSE body', async () => {
  const { post } = await setupResponsesApp();
  let upstreamCalls = 0;

  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/responses') {
        upstreamCalls++;
        return responsesSse();
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await post({ model: 'test-model', input: 'hello', stream: true });

      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type')?.split(';')[0], 'text/event-stream');
      const body = await response.text();
      assert(body.includes('event: response.completed'));
      // The source boundary mints its own response id; upstream's "resp_test" is discarded.
      const completedMatch = body.match(/"id":"(resp_[A-Za-z0-9_-]+)"/);
      assert(completedMatch !== null, 'expected a source-owned response id in the SSE body');
      assert(completedMatch[1] !== 'resp_test', 'expected the source boundary to replace the upstream response id');
      assertEquals(body.split('data: [DONE]').length - 1, 1);
      assert(body.endsWith('data: [DONE]\n\n'), 'expected the SSE body to terminate on the [DONE] sentinel');
      assertEquals(upstreamCalls, 1);
    },
  );
  await flushBackground();
});

test('POST /v1/responses terminates an SSE stream with error when an output item cannot be persisted', async () => {
  const { repo, post } = await setupResponsesApp();
  const persistence = vi.spyOn(repo.openaiResponsesItems, 'insertMany').mockRejectedValue(new Error('simulated item persistence failure'));
  try {
    await withMockedFetch(
      request => {
        if (new URL(request.url).pathname === '/v1/responses') return responsesSse();
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const response = await post({ model: 'test-model', input: 'hello', stream: true });

        // Streaming headers are already committed, so the protocol error frame is
        // the failure signal; a successful terminal frame must never follow it.
        assertEquals(response.status, 200);
        const body = await response.text();
        assert(body.includes('event: error'));
        assert(body.includes('simulated item persistence failure'));
        assert(!body.includes('event: response.output_item.done'));
        assert(!body.includes('event: response.completed'));
        assert(body.endsWith('data: [DONE]\n\n'), 'expected the failed stream to end with the transport sentinel');
      },
    );
    await flushBackground();
  } finally {
    persistence.mockRestore();
  }
});

test('POST /v1/responses returns 502 when the response snapshot cannot be persisted', async () => {
  const { repo, post } = await setupResponsesApp();
  const persistence = vi.spyOn(repo.openaiResponsesSnapshots, 'insert').mockRejectedValue(new Error('simulated snapshot persistence failure'));
  try {
    await withMockedFetch(
      request => {
        if (new URL(request.url).pathname === '/v1/responses') return responsesSse();
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const response = await post({ model: 'test-model', input: 'hello' });

        assertEquals(response.status, 502);
        const body = await response.json() as { error: { message: string } };
        assertEquals(body.error.message, 'simulated snapshot persistence failure');
      },
    );
    await flushBackground();
  } finally {
    persistence.mockRestore();
  }
});

const compactTurn = async (
  upstream: Partial<OpenAIResponsesResultEx> = {},
  requestFields: Record<string, unknown> = {},
): Promise<{ upstream: OpenAIResponsesResultEx; response: Response }> => {
  const { post } = await setupResponsesApp();
  const compactionItem = { type: 'compaction' as const, id: 'cmp_1', encrypted_content: 'ENC' };
  const compactionResult: OpenAIResponsesResultEx = {
    ...makeOpenAIResponsesResult(),
    object: 'response.compaction',
    output: [compactionItem] as unknown as OpenAIResponsesResultEx['output'],
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
    ...upstream,
  };

  let response!: Response;
  await withMockedFetch(
    request => {
      if (new URL(request.url).pathname === '/v1/responses/compact') {
        return Response.json(compactionResult);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      response = await post({
        model: 'test-model',
        input: [{ type: 'message', role: 'user', content: 'kept' }],
        store: false,
        ...requestFields,
      }, '/v1/responses/compact');
    },
  );
  await flushBackground();
  return { upstream: compactionResult, response };
};

test('POST /v1/responses/compact answers the compaction resource, not the response resource', async () => {
  const { upstream, response } = await compactTurn(
    { usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } },
    { temperature: 0.3 },
  );

  assertEquals(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assertEquals(missingRequiredCompactionKeys(body), []);
  assertEquals(typeof body.created_at, 'number');
  assertEquals(body.usage, {
    input_tokens: 12,
    output_tokens: 3,
    total_tokens: 15,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  });
  assertEquals(responseOnlyKeysAdded(upstream, body), []);
});

test('POST /v1/responses/compact reports the failure when the upstream reported no usage', async () => {
  const { response } = await compactTurn({ usage: null });

  assertEquals(response.status, 502);
  const body = await response.json() as { error: { type: string; message: string } };
  assertEquals(body.error.type, 'internal_error');
  assertStringIncludes(body.error.message, 'no token usage');
});
