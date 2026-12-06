import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildTestResponsesEntries,
  createStubResponsesPlugin,
  makeSimpleResponseEvents,
  seedUpstreamModel,
} from './fixtures.ts';
import {
  openaiResponsesBodySpace,
  openaiResponsesHttpSpace,
  openaiResponsesWebSocketSpace,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/space.ts';
import {
  initOpenAIResponsesWebSocketUpgradeResolver,
  KEEP_ALIVE_EVENT_TYPE,
  type OpenAIResponsesWebSocketHandlers,
  type OpenAIResponsesWebSocketSocket,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../common/test-fixtures.ts';
import { ok } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const waitFor = async (
  predicate: () => boolean,
  label: string | (() => string) = 'WebSocket condition',
  timeoutMs = 800,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const msg = typeof label === 'function' ? label() : label;
      throw new Error(`Timed out waiting for ${msg}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

interface FakeWsHarness {
  readonly sent: Record<string, unknown>[];
  readonly sendClient: (payload: unknown) => void;
  readonly close: () => Promise<void>;
  readonly bg: Promise<unknown>[];
}

const openFakeWebSocket = async (args: {
  readonly entries: ReturnType<typeof buildTestResponsesEntries>;
  readonly env: ReturnType<typeof createTestPipelineEnv>;
  readonly keepAliveIntervalMs?: number;
}): Promise<FakeWsHarness> => {
  const { entries, env, keepAliveIntervalMs } = args;
  let capturedHandlers: OpenAIResponsesWebSocketHandlers | null = null;
  initOpenAIResponsesWebSocketUpgradeResolver(async (_c, handlers) => {
    capturedHandlers = handlers;
    return new Response(null, { status: 200 });
  });

  const bg: Promise<unknown>[] = [];
  const handler = entries.createWebSocketHandler({
    resolveBindings: () => env.bindings,
    waitUntil: () => p => { bg.push(p); },
    ...(keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs } : {}),
    serviceOverrides: () => ({
      fetcherOverrides: { runDirectFetch: async () => new Response('ok') },
      externalResourceFetcher: env.services.externalResourceFetcher,
      localWebSearch: env.services.localWebSearch,
    }),
  });

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', env.services.auth.apiKey);
    c.set('user', env.services.auth.user);
    return await next();
  });
  app.get('/v1/responses', handler);

  const upgradeRes = await app.fetch(new Request('https://gateway.test/v1/responses', {
    method: 'GET',
    headers: { upgrade: 'websocket', authorization: `Bearer ${env.services.auth.apiKey.key}` },
  }));
  expect(upgradeRes.status).toBe(200);
  expect(capturedHandlers).not.toBeNull();

  const sent: Record<string, unknown>[] = [];
  const socket: OpenAIResponsesWebSocketSocket = {
    readyState: 1,
    send: data => { sent.push(JSON.parse(data) as Record<string, unknown>); },
  };

  return {
    sent,
    bg,
    sendClient: payload => {
      capturedHandlers!.onMessage({ data: JSON.stringify(payload) }, socket);
    },
    close: async () => {
      capturedHandlers!.onClose({}, socket);
      await Promise.all(bg);
    },
  };
};

afterEach(() => {
  initOpenAIResponsesWebSocketUpgradeResolver(null);
});

describe('OpenAI Responses WebSocket pipeline and host controller', () => {
  it('scopes ws.responseId exclusively to openaiResponsesWebSocketSpace and serves multi-turn previous_response_id with store:false plus DumpAccumulator method=WS', async () => {
    expect(openaiResponsesWebSocketSpace).not.toBe(openaiResponsesHttpSpace);
    expect(openaiResponsesWebSocketSpace).not.toBe(openaiResponsesBodySpace);

    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const env = createTestPipelineEnv({
      auth: { apiKey },
      runDirectFetch: async () => new Response('ok'),
    });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        return {
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: seenPayloads.length === 1 ? 'WS turn 1' : 'WS turn 2',
              responseId: `resp_up_ws_${seenPayloads.length}`,
              messageId: `msg_ws_${seenPayloads.length}`,
            }).map(e => ok(e)),
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const ws = await openFakeWebSocket({ entries, env });
    ws.sendClient({
      type: 'response.create',
      event_id: 'evt_1',
      model: 'gpt-test',
      store: false,
      input: 'First WS message',
    });

    await waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
    const completed1 = ws.sent.find(m => m.type === 'response.completed') as { response: { id: string } };
    expect(completed1.response.id).toMatch(/^resp_/);

    // Turn 2 references turn 1's responseId via connection-local cache even though store was false!
    ws.sendClient({
      type: 'response.create',
      event_id: 'evt_2',
      model: 'gpt-test',
      store: false,
      previous_response_id: completed1.response.id,
      input: 'Second WS message',
    });

    await waitFor(() => ws.sent.filter(m => m.type === 'response.completed').length === 2);
    await ws.close();

    expect(seenPayloads).toHaveLength(2);
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('First WS message');
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('WS turn 1');
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Second WS message');

    // DumpAccumulator captured method: 'WS' via per-request bindings.
    expect(env.dumpStubs.stored.length).toBeGreaterThanOrEqual(2);
    expect(env.dumpStubs.stored[0]!.record.meta.method).toBe('WS');
  });

  it('answers generate:false warmup locally on WebSocket without dialing upstream and records zero-token usage', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({
      auth: { apiKey },
      runDirectFetch: async () => new Response('ok'),
    });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let upstreamCalls = 0;
    const plugin = createStubResponsesPlugin({
      onGenerate: async () => {
        upstreamCalls += 1;
        return { outcome: { kind: 'events', events: makeSimpleResponseEvents().map(e => ok(e)) } };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const ws = await openFakeWebSocket({ entries, env });
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      generate: false,
      input: 'Warmup context',
    });

    await waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
    await ws.close();

    expect(upstreamCalls).toBe(0);
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.requests).toBe(1);
  });

  it('handles response.interrupt at host level, emits interrupted events + response.incomplete, and commits snapshot for follow-up previous_response_id', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({
      auth: { apiKey },
      runDirectFetch: async () => new Response('ok'),
    });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let releasePause: (() => void) | undefined;
    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        if (seenPayloads.length === 1) {
          return {
            outcome: {
              kind: 'generator',
              async *create() {
                const base: OpenAIResponsesResultEx = {
                  id: 'resp_up_int',
                  object: 'response',
                  model: 'gpt-test',
                  status: 'in_progress',
                  output: [],
                  error: null,
                  incomplete_details: null,
                };
                const created: OpenAIResponsesStreamEventEx = {
                  type: 'response.created',
                  sequence_number: 0,
                  response: base,
                };
                const added: OpenAIResponsesStreamEventEx = {
                  type: 'response.output_item.added',
                  sequence_number: 1,
                  output_index: 0,
                  item: {
                    type: 'message',
                    id: 'msg_partial_1',
                    role: 'assistant',
                    status: 'in_progress',
                    content: [],
                  },
                };
                yield ok(created);
                yield ok(added);
                await new Promise<void>(resolve => {
                  releasePause = resolve;
                  setTimeout(resolve, 200);
                });
              },
            },
          };
        }
        return {
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({ text: 'Recovered after interrupt', messageId: 'msg_after_int' }).map(e => ok(e)),
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const ws = await openFakeWebSocket({ entries, env });
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      store: false,
      input: 'Long task to interrupt',
    });

    await waitFor(() => ws.sent.some(m => m.type === 'response.output_item.added'));
    const createdFrame = ws.sent.find(m => m.type === 'response.created') as { response: { id: string } };
    const responseId = createdFrame.response.id;

    ws.sendClient({
      type: 'response.interrupt',
      event_id: 'evt_int_1',
      response_id: responseId,
      mode: 'discard_partial_items',
    });
    await waitFor(
      () => ws.sent.some(m => m.type === 'response.interrupt.accepted' && m.response_id === responseId),
      () => `interrupt accepted; sent=${JSON.stringify(ws.sent)}`,
    );
    releasePause?.();

    await waitFor(() => ws.sent.some(m => m.type === 'response.incomplete'));

    expect(ws.sent.some(m => m.type === 'response.interrupt.accepted' && m.response_id === responseId)).toBe(true);
    expect(ws.sent.some(m => m.type === 'response.output_item.interrupted')).toBe(true);
    const incompleteFrame = ws.sent.find(m => m.type === 'response.incomplete') as {
      response: { id: string; incomplete_details: { reason: string } };
    };
    expect(incompleteFrame.response.id).toBe(responseId);
    expect(incompleteFrame.response.incomplete_details.reason).toBe('interrupted');

    // Follow-up turn referencing the interrupted response id works via committed snapshot!
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      store: false,
      previous_response_id: responseId,
      input: 'Try a shorter approach',
    });
    await waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
    await ws.close();

    expect(seenPayloads).toHaveLength(2);
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Long task to interrupt');
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Try a shorter approach');
  });

  it('preserves WebSocket status 500 on pre-header panic, emits keepalive frames after first event, and re-authenticates API key per turn against bindings.repo', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({
      auth: { apiKey },
      runDirectFetch: async () => new Response('ok'),
    });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let turnNumber = 0;
    const plugin = createStubResponsesPlugin({
      onGenerate: async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          // Pre-header panic!
          throw new Error('pre-header ws panic');
        }
        return {
          outcome: {
            kind: 'generator',
            async *create() {
              const events = makeSimpleResponseEvents({ text: 'after ws keepalive', messageId: 'msg_ka_1' });
              yield ok(events[0]!);
              await new Promise(resolve => setTimeout(resolve, 45));
              for (const event of events.slice(1)) yield ok(event);
            },
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const ws = await openFakeWebSocket({ entries, env, keepAliveIntervalMs: 15 });

    // Turn 1: pre-header panic -> status 500 (NOT 502!).
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      input: 'Trigger pre-header panic',
    });
    await waitFor(() => ws.sent.some(m => m.type === 'error'));
    const panicFrame = ws.sent.find(m => m.type === 'error') as { status: number; error: { message: string } };
    expect(panicFrame.status).toBe(500);
    expect(panicFrame.error.message).toContain('pre-header ws panic');

    // Turn 2: slow stream emits floway:keep_alive after first event with monotonic sequence_number.
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      input: 'Trigger keepalive',
    });
    await waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
    expect(ws.sent.some(m => m.type === KEEP_ALIVE_EVENT_TYPE)).toBe(true);

    // Revoke API key in per-request bindings.repo before turn 3 -> rejected with 401!
    await env.repo.apiKeys.softDelete(apiKey.id);
    const errorCountBefore = ws.sent.filter(m => m.type === 'error').length;
    ws.sendClient({
      type: 'response.create',
      model: 'gpt-test',
      input: 'Should be rejected after key revocation',
    });
    await waitFor(() => ws.sent.filter(m => m.type === 'error').length > errorCountBefore);
    const authErr = ws.sent.filter(m => m.type === 'error').at(-1) as { status: number };
    expect(authErr.status).toBe(401);

    await ws.close();
  });
});
