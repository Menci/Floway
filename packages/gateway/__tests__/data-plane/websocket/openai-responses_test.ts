import { Hono, type ExecutionContext } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  openaiResponsesFacts,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketEntryFacts,
  type OpenAIResponsesWebSocketExitFacts,
} from '../../../src/data-plane/pipelines/chat/openai-responses/lib/facts.ts';
import { OpenAIResponsesInterruption } from '../../../src/data-plane/pipelines/chat/openai-responses/lib/interruption.ts';
import type { SelectedCandidate, UsageObservation } from '../../../src/data-plane/pipelines/common/facts.ts';
import type { GatewayServices } from '../../../src/data-plane/pipelines/common/services.ts';
import {
  createOpenAIResponsesWebSocketHandler,
  KEEP_ALIVE_EVENT_TYPE,
  openaiResponsesWebSocket,
  type CreateOpenAIResponsesWebSocketHandlerOptions,
} from '../../../src/data-plane/websocket/openai-responses.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import { authMiddleware, type AuthVars } from '../../../src/middleware/auth.ts';
import { initBackgroundSchedulerResolver } from '../../../src/runtime/background.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { saveUpstreamForTest } from '../../repo/upstreams.ts';
import { buildCustomUpstreamRecord, setupAppTest, warmModelsForTest } from '../../test-utils/app.ts';
import { trackBackground } from '../../test-utils/background-tracker.ts';
import { installWorkerWebSocketRuntime, type TestWorkerWebSocket } from '../../test-utils/worker-websocket.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Result, type StageScope } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { withMockedFetch } from '@floway-dev/test-utils';
import type { ProtocolStreamError, UpstreamOutcome } from '@floway-dev/upstream';

const makeResponse = (id: string, status: OpenAIResponsesResultEx['status'], text = 'ok'): OpenAIResponsesResultEx => ({
  id,
  object: 'response',
  model: 'gpt-5',
  status,
  output: status === 'completed'
    ? [{
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      }]
    : [],
  error: null,
  incomplete_details: status === 'incomplete' ? { reason: 'interrupted' } : null,
});

const waitForMessages = async (
  socket: TestWorkerWebSocket,
  done: (messages: readonly Record<string, unknown>[]) => boolean,
  timeoutMs = 2_000,
): Promise<readonly Record<string, unknown>[]> => {
  const messages: Record<string, unknown>[] = [];
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error(`Timed out waiting for WS messages; received ${JSON.stringify(messages)}`));
    }, timeoutMs);
    const onMessage = (event: Event): void => {
      const parsed = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
      messages.push(parsed);
      if (!done(messages)) return;
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      resolve(messages);
    };
    socket.addEventListener('message', onMessage);
  });
};

const makeWsApp = (options?: CreateOpenAIResponsesWebSocketHandlerOptions) => {
  const wsApp = new Hono<{ Variables: AuthVars }>();
  wsApp.use('*', authMiddleware);
  wsApp.get('/v1/responses', options === undefined ? openaiResponsesWebSocket : createOpenAIResponsesWebSocketHandler(options));
  return wsApp;
};

const makeCustomWsEntry = (
  execute: (
    facts: OpenAIResponsesWebSocketEntryFacts,
    scope: StageScope<GatewayServices>,
  ) => Promise<OpenAIResponsesWebSocketExitFacts>,
): OpenAIResponsesWebSocketEntry => {
  const { defineStage, compose } = openaiResponsesFacts;
  const stage = defineStage({
    name: 'test.ws-entry-stage',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        'ws.message': required<JsonObject>(),
        'ws.responseId': optional<string>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    execute: execute as never,
  });
  return asEntry(compose('test.ws-entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      'ws.message': required<JsonObject>(),
      'ws.responseId': optional<string>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: stage,
  }));
};

const connectWs = async (
  wsApp: ReturnType<typeof makeWsApp>,
  apiKey: string,
): Promise<{
  readonly client: TestWorkerWebSocket;
  readonly server: TestWorkerWebSocket;
  readonly response: Response;
  readonly sessionLifetime: Promise<unknown>;
  readonly restore: () => void;
}> => {
  const runtime = installWorkerWebSocketRuntime();
  const lifetimes: Promise<unknown>[] = [];
  initBackgroundSchedulerResolver(_c => promise => {
    lifetimes.push(Promise.resolve(promise));
    trackBackground(promise);
  });
  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  } satisfies ExecutionContext;
  try {
    const response = await wsApp.fetch(new Request('https://gateway.test/v1/responses', {
      method: 'GET',
      headers: { upgrade: 'websocket', 'x-api-key': apiKey },
    }), {}, executionCtx);
    expect(response.status).toBe(101);
    const pair = runtime.pairs.at(-1)!;
    return {
      client: pair.client,
      server: pair.server,
      response,
      sessionLifetime: lifetimes[0]!,
      restore: () => runtime.restore(),
    };
  } finally {
    initBackgroundSchedulerResolver(_c => trackBackground);
  }
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('OpenAI Responses WebSocket host', () => {
  test('returns 426 without Upgrade: websocket and sets x-reasoning-included on 101', async () => {
    const { apiKey } = await setupAppTest();
    const wsApp = makeWsApp();
    const res426 = await wsApp.request('/v1/responses', {
      method: 'GET',
      headers: { 'x-api-key': apiKey.key },
    });
    expect(res426.status).toBe(426);

    const conn = await connectWs(wsApp, apiKey.key);
    try {
      expect(conn.response.status).toBe(101);
      expect(conn.response.headers.get('x-reasoning-included')).toBe('true');
      conn.client.close();
      await conn.sessionLifetime;
    } finally {
      conn.restore();
    }
  });

  test('wakes up immediately on socket close without waiting for the 15s keep-alive timer and delivers non-abort panics', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const subAbort = new AbortController();
    const dumpIterator = dumpStubs.broker.subscribe(apiKey.id, subAbort.signal)[Symbol.asyncIterator]();

    // 1. Instant abort/close wakeup with a 15_000ms keep-alive timer while the
    //    upstream read remains unresolved.
    const hanging = Promise.withResolvers<void>();
    const streamEntered = Promise.withResolvers<void>();
    let discarded = false;
    const stallEntry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId'] ?? 'resp_stall';
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* (_producer) {
        try {
          yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
          streamEntered.resolve();
          await hanging.promise;
        } finally {
          discarded = true;
        }
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn1 = await connectWs(makeWsApp({ entry: stallEntry, keepAliveIntervalMs: 15_000 }), apiKey.key);
    try {
      const createdPromise = waitForMessages(conn1.client, msgs => msgs.some(m => m.type === 'response.created'));
      conn1.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: 'hi' }));
      await createdPromise;
      await streamEntered.promise;

      const closedAt = performance.now();
      conn1.client.close();
      // Keep hanging.promise unresolved while verifying that the turn exited
      // nextWebSocketFrame and finalized its 499 dump immediately.
      const recorded = await dumpIterator.next();
      const elapsedMs = performance.now() - closedAt;

      expect(recorded.done).toBe(false);
      expect(recorded.value.status).toBe(499);
      expect(elapsedMs).toBeLessThan(1_000);
      expect(discarded).toBe(false);

      // Now unblock the hanging generator so the background drain completes.
      hanging.resolve();
      await conn1.sessionLifetime;
      expect(discarded).toBe(true);
    } finally {
      subAbort.abort();
      conn1.restore();
    }

    // 2. Non-abort panic delivers a 500 error envelope with stack trace to an open socket.
    const panicEntry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId'] ?? 'resp_panic';
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        throw new Error('ws mid-stream bug');
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn2 = await connectWs(makeWsApp({ entry: panicEntry }), apiKey.key);
    try {
      const messagesPromise = waitForMessages(conn2.client, msgs => msgs.some(m => m.type === 'error'));
      conn2.client.send(JSON.stringify({ type: 'response.create', event_id: 'evt_panic', model: 'gpt-5', input: 'boom' }));
      const messages = await messagesPromise;
      const errorFrame = messages.find(m => m.type === 'error') as {
        status: number;
        event_id?: string;
        error: { type: string; code: string; message: string; provider_specific_fields: { stack?: string } };
      };
      expect(errorFrame.status).toBe(500);
      expect(errorFrame.event_id).toBe('evt_panic');
      expect(errorFrame.error.code).toBe('internal_error');
      expect(errorFrame.error.message).toBe('ws mid-stream bug');
      expect(errorFrame.error.provider_specific_fields.stack).toContain('ws mid-stream bug');
      conn2.client.close();
      await conn2.sessionLifetime;
    } finally {
      conn2.restore();
    }
  });

  test('ignores trailing non-error frames after terminal event without evicting committed snapshots', async () => {
    const { apiKey } = await setupAppTest();
    let turnNumber = 0;
    const seenPreviousSnapshots: Array<string | null> = [];

    const trailingEntry = makeCustomWsEntry(async (facts, scope) => {
      turnNumber += 1;
      const responseId = facts['ws.responseId'] ?? `resp_${turnNumber}`;
      const store = scope.services.responsesStore(facts['serve.startedAt'], false);
      const prevId = typeof facts['ws.message'].previous_response_id === 'string'
        ? facts['ws.message'].previous_response_id
        : undefined;
      if (prevId !== undefined) {
        const snapshot = await store.loadSnapshot(prevId);
        seenPreviousSnapshots.push(snapshot === null ? null : snapshot.id);
      }
      await store.persistOutputItem({
        id: `item_${turnNumber}`,
        apiKeyId: store.apiKeyId,
        payload: { item: { type: 'message', role: 'assistant', content: [] } },
        itemHash: `hash_${turnNumber}`,
        refreshedAt: Date.now(),
      });
      await store.commitSnapshot(responseId, 'append', [`item_${turnNumber}`]);

      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        yield { ok: true, value: { type: 'response.completed', sequence_number: 1, response: makeResponse(responseId, 'completed', `turn-${turnNumber}`) } };
        // Trailing non-error frame after terminal event must be ignored, not evict the snapshot.
        yield { ok: true, value: { type: 'response.output_text.delta', sequence_number: 2, item_id: `msg_${responseId}`, output_index: 0, content_index: 0, delta: 'trailing', logprobs: [] } };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn = await connectWs(makeWsApp({ entry: trailingEntry }), apiKey.key);
    try {
      const firstPromise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: 'first', store: false }));
      const firstMessages = await firstPromise;
      expect(firstMessages.map(m => m.type)).toEqual(['response.created', 'response.completed']);
      const firstId = (firstMessages[1] as { response: { id: string } }).response.id;

      const secondPromise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', previous_response_id: firstId, input: 'second', store: false }));
      const secondMessages = await secondPromise;
      expect(secondMessages.map(m => m.type)).toEqual(['response.created', 'response.completed']);
      const secondId = (secondMessages[1] as { response: { id: string } }).response.id;

      const thirdPromise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', previous_response_id: secondId, input: 'third', store: false }));
      await thirdPromise;

      expect(seenPreviousSnapshots).toEqual([firstId, secondId]);

      conn.client.close();
      await conn.sessionLifetime;
    } finally {
      conn.restore();
    }
  });

  test('bounds terminalResponseIds with FIFO eviction at maxTerminalResponseIds', async () => {
    const { apiKey } = await setupAppTest();

    const quickEntry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId']!;
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        yield { ok: true, value: { type: 'response.completed', sequence_number: 1, response: makeResponse(responseId, 'completed') } };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn = await connectWs(makeWsApp({ entry: quickEntry, maxTerminalResponseIds: 3 }), apiKey.key);
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const done = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
        conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: `turn-${i}` }));
        const msgs = await done;
        ids.push((msgs.find(m => m.type === 'response.completed') as { response: { id: string } }).response.id);
      }

      // The newest terminal ID (ids[3]) is still remembered, so interrupting it is silently ignored.
      // The oldest terminal ID (ids[0]) was evicted by the FIFO cap of 3, so interrupting it returns response_not_found.
      const errorPromise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'error'));
      conn.client.send(JSON.stringify({ type: 'response.interrupt', event_id: 'int_recent', response_id: ids[3], mode: 'discard_partial_items' }));
      conn.client.send(JSON.stringify({ type: 'response.interrupt', event_id: 'int_evicted', response_id: ids[0], mode: 'discard_partial_items' }));
      const frames = await errorPromise;

      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        type: 'error',
        status: 400,
        event_id: 'int_evicted',
        error: { code: 'response_not_found' },
      });

      conn.client.close();
      await conn.sessionLifetime;
    } finally {
      conn.restore();
    }
  });

  test('supports keep-alive sequence renumbering, response.interrupt -> response.incomplete, warmup, and previous_response_not_found', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();
    await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
      id: 'up_ws_custom',
      config: {
        baseUrl: 'https://ws-custom.test',
        ingressHeadersRules: [],
        apiKey: 'sk-custom',
        endpoints: { openaiResponses: {} },
        modelsFetch: { enabled: false, authStyle: 'bearer' },
      },
    }), {
      manualModels: [{ upstreamModelId: 'gpt-5', kind: 'chat', endpoints: { openaiResponses: {} } }],
    });

    // 1. Keep-alive renumbering + response.interrupt -> response.incomplete on a controlled stream entry.
    const interruptReady = Promise.withResolvers<void>();
    const interruptibleEntry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId']!;
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* (producer): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>> {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        interruptReady.resolve();
        // Wait for at least one keep-alive tick, then wait for interrupt abort.
        await new Promise<void>(resolve => {
          if (producer.signal.aborted) {
            resolve();
            return;
          }
          producer.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        expect(producer.signal.reason).toBeInstanceOf(OpenAIResponsesInterruption);
        yield {
          ok: true,
          value: {
            type: 'response.output_item.interrupted',
            response_id: responseId,
            item_id: 'item_partial',
            output_index: 0,
            sequence_number: 1,
          },
        };
        yield {
          ok: true,
          value: {
            type: 'response.incomplete',
            sequence_number: 2,
            response: makeResponse(responseId, 'incomplete'),
          },
        };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn1 = await connectWs(makeWsApp({ entry: interruptibleEntry, keepAliveIntervalMs: 20 }), apiKey.key);
    try {
      const received: Record<string, unknown>[] = [];
      const done = Promise.withResolvers<void>();
      let sentInterrupt = false;
      conn1.client.addEventListener('message', event => {
        const msg = JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>;
        received.push(msg);
        if (!sentInterrupt && msg.type === KEEP_ALIVE_EVENT_TYPE) {
          sentInterrupt = true;
          const created = received.find(m => m.type === 'response.created') as { response: { id: string } };
          conn1.client.send(JSON.stringify({
            type: 'response.interrupt',
            event_id: 'evt_int',
            response_id: created.response.id,
            mode: 'discard_partial_items',
          }));
        }
        if (msg.type === 'response.incomplete') done.resolve();
      });

      conn1.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: 'think' }));
      await interruptReady.promise;
      await done.promise;

      const types = received.map(m => m.type);
      expect(types[0]).toBe('response.created');
      expect(types).toContain(KEEP_ALIVE_EVENT_TYPE);
      expect(types).toContain('response.interrupt.accepted');
      expect(types).toContain('response.output_item.interrupted');
      expect(types.at(-1)).toBe('response.incomplete');

      const sequences = received.map(m => m.sequence_number as number);
      for (let i = 1; i < sequences.length; i += 1) {
        expect(sequences[i]).toBeGreaterThan(sequences[i - 1]!);
      }

      conn1.client.close();
      await conn1.sessionLifetime;
    } finally {
      conn1.restore();
    }

    // 2. Full real pipeline entry: warmup (generate: false) and previous_response_not_found.
    await withMockedFetch(
      async request => {
        throw new Error(`Unexpected upstream call: ${request.url}`);
      },
      async () => {
        await warmModelsForTest();
        const conn2 = await connectWs(makeWsApp(), apiKey.key);
        try {
          const warmupDone = waitForMessages(conn2.client, msgs => msgs.some(m => m.type === 'response.completed'));
          conn2.client.send(JSON.stringify({
            type: 'response.create',
            model: 'gpt-5',
            input: [],
            generate: false,
            store: false,
          }));
          const warmupMsgs = await warmupDone;
          expect(warmupMsgs.some(m => m.type === 'response.completed')).toBe(true);

          const missingDone = waitForMessages(conn2.client, msgs => msgs.some(m => m.type === 'error'));
          conn2.client.send(JSON.stringify({
            type: 'response.create',
            model: 'gpt-5',
            previous_response_id: 'resp_does_not_exist',
            input: 'hello',
          }));
          const missingMsgs = await missingDone;
          expect(missingMsgs[0]).toMatchObject({
            type: 'error',
            status: 400,
            error: {
              code: 'previous_response_not_found',
              param: 'previous_response_id',
            },
          });

          conn2.client.close();
          await conn2.sessionLifetime;
        } finally {
          conn2.restore();
        }
      },
    );
  });

  test('routes post-exit cursor.next() panics to the background error path instead of swallowing them', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const subAbort = new AbortController();
    const dumpIterator = dumpStubs.broker.subscribe(apiKey.id, subAbort.signal)[Symbol.asyncIterator]();

    const hanging = Promise.withResolvers<void>();
    const streamEntered = Promise.withResolvers<void>();
    const postExitPanic = new Error('post-exit stream read panic');

    const entry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId'] ?? 'resp_post_exit';
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        streamEntered.resolve();
        await hanging.promise;
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const conn = await connectWs(makeWsApp({ entry, keepAliveIntervalMs: 15 }), apiKey.key);
    try {
      const createdPromise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.created'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: 'hi' }));
      await createdPromise;
      await streamEntered.promise;

      // Mark the server socket closed without firing the close event so
      // nextWebSocketFrame exits via keepAlive() returning false.
      conn.server.readyState = WebSocket.CLOSED;
      const recorded = await dumpIterator.next();
      expect(recorded.done).toBe(false);
      expect(recorded.value.status).toBe(499);

      // Now reject the in-flight cursor.next() after nextWebSocketFrame exited.
      hanging.reject(postExitPanic);
      conn.client.close();
      await conn.sessionLifetime;

      expect(errorSpy).toHaveBeenCalledWith('[ws-background]', postExitPanic);
    } finally {
      errorSpy.mockRestore();
      subAbort.abort();
      conn.restore();
    }
  });

  test('forwards standalone Ok error event followed by native done without spurious internal_error and evicts previous_response_id', async () => {
    const { apiKey } = await setupAppTest();
    let turnNumber = 0;
    const seenPreviousSnapshots: Array<string | null> = [];

    const entry = makeCustomWsEntry(async (facts, scope) => {
      turnNumber += 1;
      const responseId = facts['ws.responseId'] ?? `resp_err_${turnNumber}`;
      const store = scope.services.responsesStore(facts['serve.startedAt'], false);
      const prevId = typeof facts['ws.message'].previous_response_id === 'string'
        ? facts['ws.message'].previous_response_id
        : undefined;
      if (prevId !== undefined) {
        const snapshot = await store.loadSnapshot(prevId);
        seenPreviousSnapshots.push(snapshot === null ? null : snapshot.id);
      }

      if (turnNumber === 1) {
        await store.persistOutputItem({
          id: 'item_seed',
          apiKeyId: store.apiKeyId,
          payload: { item: { type: 'message', role: 'assistant', content: [] } },
          itemHash: 'hash_seed',
          refreshedAt: Date.now(),
        });
        await store.commitSnapshot(responseId, 'append', ['item_seed']);
        const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
          yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
          yield { ok: true, value: { type: 'response.completed', sequence_number: 1, response: makeResponse(responseId, 'completed', 'seeded') } };
        });
        return {
          http: { status: 200, statusText: 'OK', headers: [], body: null },
          outcome: { kind: 'stream', stream },
        };
      }

      if (turnNumber === 2) {
        const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
          yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
          yield {
            ok: true,
            value: {
              type: 'error',
              sequence_number: 1,
              code: 'server_error',
              message: 'upstream standalone error',
              param: null,
            },
          };
        });
        return {
          http: { status: 200, statusText: 'OK', headers: [], body: null },
          outcome: { kind: 'stream', stream },
        };
      }

      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        yield { ok: true, value: { type: 'response.completed', sequence_number: 1, response: makeResponse(responseId, 'completed', 'after') } };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn = await connectWs(makeWsApp({ entry }), apiKey.key);
    try {
      const turn1Promise = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', input: 'seed', store: false }));
      const turn1Messages = await turn1Promise;
      const seededId = (turn1Messages.find(m => m.type === 'response.completed') as { response: { id: string } }).response.id;

      const turn2Received: Record<string, unknown>[] = [];
      conn.client.addEventListener('message', event => {
        turn2Received.push(JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>);
      });

      const turn3Done = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'response.completed'));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', previous_response_id: seededId, input: 'err', store: false }));
      conn.client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5', previous_response_id: seededId, input: 'probe', store: false }));
      await turn3Done;

      const turn2Errors = turn2Received.filter(m => m.type === 'error');
      expect(turn2Errors).toHaveLength(1);
      expect(turn2Errors[0]).toMatchObject({
        type: 'error',
        code: 'server_error',
        message: 'upstream standalone error',
      });
      // Turn 2 saw the seeded snapshot; turn 2's standalone error evicted it
      // so turn 3 observed null.
      expect(seenPreviousSnapshots).toEqual([seededId, null]);

      conn.client.close();
      await conn.sessionLifetime;
    } finally {
      conn.restore();
    }
  });

  test('delivers an error envelope to an open client when a non-aborted stream yields an abort error item', async () => {
    const { apiKey } = await setupAppTest();
    const upstreamTimeout = new Error('upstream timed out');

    const entry = makeCustomWsEntry(async (facts, scope) => {
      const responseId = facts['ws.responseId'] ?? 'resp_upstream_abort';
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { type: 'response.created', sequence_number: 0, response: makeResponse(responseId, 'in_progress') } };
        yield { ok: false, error: { kind: 'abort', cause: upstreamTimeout } };
      });
      return {
        http: { status: 200, statusText: 'OK', headers: [], body: null },
        outcome: { kind: 'stream', stream },
      };
    });

    const conn = await connectWs(makeWsApp({ entry }), apiKey.key);
    try {
      const done = waitForMessages(conn.client, msgs => msgs.some(m => m.type === 'error'));
      conn.client.send(JSON.stringify({ type: 'response.create', event_id: 'evt_timeout', model: 'gpt-5', input: 'hi' }));
      const messages = await done;
      const errFrame = messages.find(m => m.type === 'error');
      expect(errFrame).toMatchObject({
        type: 'error',
        status: 500,
        event_id: 'evt_timeout',
        error: {
          code: 'internal_error',
          message: 'upstream timed out',
        },
      });
      conn.client.close();
      await conn.sessionLifetime;
    } finally {
      conn.restore();
    }
  });
});
