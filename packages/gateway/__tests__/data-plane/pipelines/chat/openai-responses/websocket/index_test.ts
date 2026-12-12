import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { servePipelineWebSocket } from '../../../../../../src/data-plane/hosts/websocket.ts';
import { openaiResponsesWebSocketEntry } from '../../../../../../src/data-plane/pipelines/chat/openai-responses/index.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../../../../../src/data-plane/pipelines/chat/openai-responses/lib/items.ts';
import { KEEP_ALIVE_EVENT_TYPE } from '../../../../../../src/data-plane/pipelines/chat/openai-responses/websocket/lib/protocol.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../../../src/data-plane/pipelines/common/index.ts';
import type { AuthVars } from '../../../../../../src/middleware/auth.ts';
import { initBackgroundSchedulerResolver } from '../../../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../../../src/runtime/bindings.ts';
import {
  initWebSocketUpgradeResolver,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '../../../../../../src/runtime/websocket.ts';
import { trackBackground } from '../../../../../test-utils/background-tracker.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../../common/test-fixtures.ts';
import {
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../fixtures.ts';
import { HttpTransportError } from '@floway-dev/http';
import { ok } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// Capture unmocked timer functions so frame waits keep a real wall-clock
// timeout even while a test fakes `setTimeout`/`Date` for keepalive checks.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

interface FakeWsHarness {
  readonly sent: Record<string, unknown>[];
  readonly sendClient: (payload: unknown) => void;
  readonly waitFor: (
    predicate: () => boolean,
    label?: string | (() => string),
    timeoutMs?: number,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly bg: Promise<unknown>[];
}

const openFakeWebSocket = async (args: {
  readonly env: ReturnType<typeof createTestPipelineEnv>;
}): Promise<FakeWsHarness> => {
  const { env } = args;
  const bg: Promise<unknown>[] = [];
  initRuntimeKind('node');
  initEnv(() => undefined);
  initExternalResourceFetcher(env.services.externalResourceFetcher);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);

  let capturedHandlers: WebSocketHandlers | null = null;
  initWebSocketUpgradeResolver(async (c, handlers, upgradeHeaders) => {
    capturedHandlers = handlers;
    for (const [name, value] of upgradeHeaders ?? []) {
      c.header(name, value);
    }
    return c.body(null, 200);
  });

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', env.services.auth.apiKey);
    c.set('user', env.services.auth.user);
    return await next();
  });
  app.get('/v1/responses', c => servePipelineWebSocket(c, { entry: openaiResponsesWebSocketEntry }));

  const upgradeRes = await app.fetch(new Request('https://gateway.test/v1/responses', {
    method: 'GET',
    headers: { upgrade: 'websocket', authorization: `Bearer ${env.services.auth.apiKey.key}` },
  }));
  expect(upgradeRes.status).toBe(200);
  expect(upgradeRes.headers.get(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER)).toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
  expect(capturedHandlers).not.toBeNull();

  const sent: Record<string, unknown>[] = [];
  const waiters = new Set<{ readonly predicate: () => boolean; readonly resolve: () => void }>();
  const notifyWaiters = (): void => {
    for (const waiter of [...waiters]) {
      if (waiter.predicate()) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };
  const socket: WebSocketSocket = {
    readyState: 1,
    send: data => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
      sent.push(JSON.parse(text) as Record<string, unknown>);
      notifyWaiters();
    },
  };

  return {
    sent,
    bg,
    sendClient: payload => {
      capturedHandlers!.onMessage({ data: JSON.stringify(payload) }, socket);
    },
    waitFor: (predicate, label = 'WebSocket condition', timeoutMs = 2_000) => {
      if (predicate()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          predicate,
          resolve: () => {
            realClearTimeout(timer);
            resolve();
          },
        };
        const timer = realSetTimeout(() => {
          waiters.delete(waiter);
          const msg = typeof label === 'function' ? label() : label;
          reject(new Error(`Timed out waiting for ${msg}`));
        }, timeoutMs);
        waiters.add(waiter);
      });
    },
    close: async () => {
      capturedHandlers!.onClose({}, socket);
      await Promise.all(bg);
    },
  };
};

afterEach(() => {
  vi.useRealTimers();
  initWebSocketUpgradeResolver(null);
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('OpenAI Responses WebSocket pipeline and host controller', () => {
  it('serves multi-turn WebSocket previous_response_id with store:false and records DumpAccumulator method=WS', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: seenPayloads.length === 1 ? 'WS turn 1' : 'WS turn 2',
              responseId: `resp_up_ws_${seenPayloads.length}`,
              messageId: `msg_ws_${seenPayloads.length}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_1',
        model: 'gpt-test',
        store: false,
        input: 'First WS message',
      });

      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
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

      await ws.waitFor(() => ws.sent.filter(m => m.type === 'response.completed').length === 2);
      await ws.close();
    });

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
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let upstreamCalls = 0;
    await withStubResponses({
      onGenerate: async () => {
        upstreamCalls += 1;
        return { response: { kind: 'events', events: makeSimpleResponseEvents().map(e => ok(e)) } };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        generate: false,
        input: 'Warmup context',
      });

      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
      await ws.close();
    });

    expect(upstreamCalls).toBe(0);
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.requests).toBe(1);
    expect(usageRows[0]!.model).toBe('gpt-test');
  });

  it('handles response.interrupt at host level, emits interrupted events + response.incomplete, and commits snapshot for follow-up previous_response_id', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let releasePause: (() => void) | undefined;
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        if (seenPayloads.length === 1) {
          return {
            response: {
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
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ text: 'Recovered after interrupt', messageId: 'msg_after_int' }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: false,
        input: 'Long task to interrupt',
      });

      // Affinity egress inserts a synthetic reasoning prefix item before the
      // partial message, so wait specifically for the message item to open.
      await ws.waitFor(() => ws.sent.some(m =>
        m.type === 'response.output_item.added'
        && (m.item as { type?: string } | undefined)?.type === 'message'));
      const createdFrame = ws.sent.find(m => m.type === 'response.created') as { response: { id: string } };
      const responseId = createdFrame.response.id;

      ws.sendClient({
        type: 'response.interrupt',
        event_id: 'evt_int_1',
        response_id: responseId,
        mode: 'discard_partial_items',
      });
      await ws.waitFor(
        () => ws.sent.some(m => m.type === 'response.interrupt.accepted' && m.response_id === responseId),
        () => `interrupt accepted; sent=${JSON.stringify(ws.sent)}`,
      );
      releasePause?.();

      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.incomplete'));

      expect(ws.sent.some(m => m.type === 'response.interrupt.accepted' && m.response_id === responseId)).toBe(true);
      expect(ws.sent.map(m => m.type)).toContain('response.output_item.interrupted');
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
      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
      await ws.close();
    });

    expect(seenPayloads).toHaveLength(2);
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Long task to interrupt');
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Try a shorter approach');
  });

  it('preserves WebSocket status 500 on pre-header panic, emits keepalive frames after first event, and re-authenticates API key per turn against bindings.repo', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let turnNumber = 0;
    let releaseKeepAliveGate!: () => void;
    const keepAliveGate = new Promise<void>(resolve => { releaseKeepAliveGate = resolve; });

    await withStubResponses({
      onGenerate: async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          // Pre-header local panic -> status 500.
          throw new Error('pre-header ws panic');
        }
        if (turnNumber === 2) {
          // Pre-header upstream transport exhaustion -> status 502.
          return {
            response: {
              kind: 'error',
              error: { kind: 'transport', error: new HttpTransportError(new Error('upstream dial reset')) },
            },
          };
        }
        return {
          response: {
            kind: 'generator',
            async *create() {
              const events = makeSimpleResponseEvents({ text: 'after ws keepalive', messageId: 'msg_ka_1' });
              yield ok(events[0]!);
              await keepAliveGate;
              for (const event of events.slice(1)) yield ok(event);
            },
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });

      // Turn 1: pre-header local panic -> status 500.
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        input: 'Trigger pre-header panic',
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'error'));
      const panicFrame = ws.sent.find(m => m.type === 'error') as { status: number; error: { message: string } };
      expect(panicFrame.status).toBe(500);
      expect(panicFrame.error.message).toContain('pre-header ws panic');

      // Turn 2: pre-header upstream transport exhaustion -> status 502.
      const errorCountBeforeTransport = ws.sent.filter(m => m.type === 'error').length;
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        input: 'Trigger pre-header transport exhaustion',
      });
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'error').length > errorCountBeforeTransport);
      const transportFrame = ws.sent.filter(m => m.type === 'error').at(-1) as { status: number; error: { message: string } };
      expect(transportFrame.status).toBe(502);
      expect(transportFrame.error.message).toContain('upstream dial reset');

      // Turn 3: slow stream emits floway:keep_alive after first event with monotonic sequence_number.
      // Fake only the timer/Date primitives keepalive reads so `performance.now()`
      // stays monotonic for stream metering, and await frames via `ws.waitFor` so
      // libuv threadpool work (`crypto.subtle.digest` in session item hashing) is
      // never raced against a fixed microtask spin count.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        ws.sendClient({
          type: 'response.create',
          model: 'gpt-test',
          input: 'Trigger keepalive',
        });
        await ws.waitFor(() => ws.sent.some(m => m.type === 'response.created'), 'response.created');
        await vi.advanceTimersByTimeAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
        await ws.waitFor(() => ws.sent.some(m => m.type === KEEP_ALIVE_EVENT_TYPE), KEEP_ALIVE_EVENT_TYPE);
        releaseKeepAliveGate();
        await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'), 'response.completed');
      } finally {
        vi.useRealTimers();
      }

      // Disabling the key mid-connection surfaces api_key_disabled; soft-deleting it surfaces invalid_api_key.
      await env.repo.apiKeys.update(apiKey.id, { enabled: false });
      const errorCountBeforeDisable = ws.sent.filter(m => m.type === 'error').length;
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        input: 'Should be rejected while key is disabled',
      });
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'error').length > errorCountBeforeDisable);
      const disabledErr = ws.sent.filter(m => m.type === 'error').at(-1) as {
        status: number;
        error: { type: string; code: string; message: string };
      };
      expect(disabledErr).toMatchObject({
        status: 401,
        error: {
          type: 'authentication_error',
          code: 'api_key_disabled',
          message: 'API key is disabled.',
        },
      });

      await env.repo.apiKeys.softDelete(apiKey.id);
      const errorCountBeforeRevoke = ws.sent.filter(m => m.type === 'error').length;
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        input: 'Should be rejected after key revocation',
      });
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'error').length > errorCountBeforeRevoke);
      const revokedErr = ws.sent.filter(m => m.type === 'error').at(-1) as {
        status: number;
        error: { type: string; code: string; message: string };
      };
      expect(revokedErr).toMatchObject({
        status: 401,
        error: {
          type: 'authentication_error',
          code: 'invalid_api_key',
          message: 'Invalid API key.',
        },
      });

      await ws.close();
    });
  });
});
