import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  chatOperationFacts,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWsSession,
} from '../../../src/data-plane/pipelines/chat/common/facts.ts';
import type { GatewayAuth, SelectedCandidate, UsageEntry } from '../../../src/data-plane/pipelines/common/facts.ts';
import {
  createOpenAIResponsesWebSocketEvents,
  KEEP_ALIVE_EVENT_TYPE,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketSocket,
} from '../../../src/data-plane/websocket/serve-openai-responses-ws.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import type { AuthVars, AuthedContext } from '../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../src/repo/types.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const SERVER_SECRET = '12'.repeat(32);

const makeResponseResource = (id: string, status: 'in_progress' | 'completed' | 'failed'): OpenAIResponsesResultEx => ({
  id,
  object: 'response',
  created_at: 1,
  model: 'gpt-4o',
  status,
  output: [],
  error: status === 'failed' ? { code: 'server_error', message: 'failed' } : null,
  incomplete_details: null,
});

const makeFakeContext = async (repo: InMemoryRepo, apiKey: ApiKey, user: User): Promise<AuthedContext> => {
  let captured!: AuthedContext;
  const app = new Hono<{ Variables: AuthVars }>();
  app.get('/v1/responses', c => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    captured = c;
    return c.text('ok');
  });
  await app.request('/v1/responses', { headers: { upgrade: 'websocket' } });
  return captured;
};

const makeFakeSocket = () => {
  const sent: Array<Record<string, unknown>> = [];
  const socket: OpenAIResponsesWebSocketSocket = {
    readyState: 1,
    send: text => { sent.push(JSON.parse(text) as Record<string, unknown>); },
  };
  return { socket, sent };
};

describe('serve-openai-responses-ws', () => {
  it('streams normal turns, emits floway:keep_alive with shifted sequence numbers, handles graceful response.interrupt via explicit turn state, and evicts previous_response_id on failure', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_ws',
      userId: user.id,
      name: 'ws',
      key: 'sk-ws',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);

    const evicted: Array<{ apiKeyId: string; id: string }> = [];
    const committedInterrupts: Array<{ responseId: string; outputItemIds: readonly string[] }> = [];
    const interruptTimeline: string[] = [];
    const session: OpenAIResponsesWsSession = {
      createStore: () => ({}),
      evictSnapshot: (apiKeyId, id) => { evicted.push({ apiKeyId, id }); },
      commitInterruptedSnapshot: async (responseId, outputItemIds) => {
        interruptTimeline.push('commit-start');
        await new Promise(resolve => setTimeout(resolve, 10));
        committedInterrupts.push({ responseId, outputItemIds });
        interruptTimeline.push('commit-done');
      },
    };

    type TurnMode = 'normal-with-keepalive' | 'interruptible' | 'pre-stream-error';
    let turnMode: TurnMode = 'normal-with-keepalive';
    let abortSignalReasons: unknown[] = [];

    const space = chatOperationFacts<'openaiResponses', OpenAIResponsesWebSocketDelivery>();
    const entry: OpenAIResponsesWebSocketEntry = asEntry(space.compose('ws-test-entry', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<OpenAIResponsesWebSocketDelivery>(),
        'ws.responseId': required<string>(),
        'ws.session': required<OpenAIResponsesWsSession>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: space.defineStage({
        name: 'ws-stub',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            'serve.startedAt': required<number>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            payload: required<CanonicalOpenAIResponsesPayload>(),
            delivery: required<OpenAIResponsesWebSocketDelivery>(),
            'ws.responseId': required<string>(),
            'ws.session': required<OpenAIResponsesWsSession>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiResponses'>>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (facts, scope) => {
          scope.signal.addEventListener('abort', () => { abortSignalReasons.push(scope.signal.reason); }, { once: true });

          if (turnMode === 'pre-stream-error') {
            const outcome: UpstreamOutcome<'openaiResponses'> = {
              kind: 'error',
              error: {
                source: 'upstream',
                status: 429,
                headers: [['retry-after', '7']],
                body: { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'slow down' } },
              },
            };
            return {
              http: { status: 429, headers: [['retry-after', '7']], body: null, startedAt: performance.now() },
              outcome,
            };
          }

          const responseId = facts['ws.responseId'];
          const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* (producer) {
            yield {
              ok: true,
              value: {
                type: 'response.created',
                sequence_number: 0,
                response: makeResponseResource(responseId, 'in_progress'),
              },
            };
            if (turnMode === 'normal-with-keepalive') {
              await new Promise(resolve => setTimeout(resolve, 45));
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 1,
                  response: makeResponseResource(responseId, 'completed'),
                },
              };
              return;
            }

            // Interruptible turn: completes item 0, opens pending item 1, then waits until aborted.
            yield {
              ok: true,
              value: {
                type: 'response.output_item.done',
                sequence_number: 1,
                output_index: 0,
                item: { id: 'item_done_0', type: 'message', role: 'assistant', status: 'completed', content: [] },
              },
            };
            yield {
              ok: true,
              value: {
                type: 'response.output_item.added',
                sequence_number: 2,
                output_index: 1,
                item: { id: 'item_pending_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
              },
            };
            await new Promise<void>(resolve => {
              if (producer.signal.aborted) { resolve(); return; }
              producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          });

          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'stream' as const, stream },
          };
        },
      }),
    }));

    const lifetimePromises: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const c = await makeFakeContext(repo, apiKey, user);
    let idCounter = 0;
    const handlers = createOpenAIResponsesWebSocketEvents(c, {
      entry,
      plugins: {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      createSession: () => session,
      repo,
      runtimeLocation: 'TEST',
      keepAliveIntervalMs: 15,
      waitUntil: work => { lifetimePromises.push(work); },
      reauthenticate: async () => true,
      createResponseId: () => `resp_test_${++idCounter}`,
      onBackgroundError: err => { bgErrors.push(err); },
    });

    // 1. Normal turn with keep-alive shifting terminal sequence_number.
    const sock1 = makeFakeSocket();
    turnMode = 'normal-with-keepalive';
    handlers.onMessage({ data: JSON.stringify({ type: 'response.create', event_id: 'ev1', model: 'gpt-4o', input: 'hi' }) }, sock1.socket);
    await new Promise(resolve => setTimeout(resolve, 120));

    const types1 = sock1.sent.map(m => m.type);
    expect(types1[0]).toBe('response.created');
    expect(types1).toContain(KEEP_ALIVE_EVENT_TYPE);
    expect(types1.at(-1)).toBe('response.completed');
    const keepAliveCount = types1.filter(t => t === KEEP_ALIVE_EVENT_TYPE).length;
    expect(sock1.sent.at(-1)?.sequence_number).toBe(1 + keepAliveCount);
    expect(sock1.sent.at(-1)?.event_id).toBe('ev1');

    // 2. Graceful response.interrupt awaits commitInterruptedSnapshot BEFORE sending response.incomplete and stamps completed_at.
    const sock2 = makeFakeSocket();
    const origSend2 = sock2.socket.send;
    sock2.socket.send = text => {
      const parsed = JSON.parse(text) as { type?: string };
      if (parsed.type === 'response.incomplete') interruptTimeline.push('sent-incomplete');
      origSend2(text);
    };
    turnMode = 'interruptible';
    abortSignalReasons = [];
    handlers.onMessage({ data: JSON.stringify({ type: 'response.create', model: 'gpt-4o', input: 'long' }) }, sock2.socket);
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(sock2.sent.map(m => m.type)).toContain('response.output_item.added');

    handlers.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        event_id: 'int1',
        response_id: 'resp_test_2',
        mode: 'discard_partial_items',
      }),
    }, sock2.socket);
    await new Promise(resolve => setTimeout(resolve, 60));

    const types2 = sock2.sent.map(m => m.type);
    expect(types2).toContain('response.interrupt.accepted');
    expect(types2).toContain('response.output_item.interrupted');
    expect(types2.at(-1)).toBe('response.incomplete');
    const incompleteFrame = sock2.sent.at(-1) as {
      response: {
        status: string;
        completed_at: unknown;
        output: Array<{ id: string }>;
        incomplete_details: { reason: string };
      };
    };
    expect(incompleteFrame.response.status).toBe('incomplete');
    expect(typeof incompleteFrame.response.completed_at).toBe('number');
    expect(incompleteFrame.response.incomplete_details).toEqual({ reason: 'interrupted' });
    expect(incompleteFrame.response.output.map(i => i.id)).toEqual(['item_done_0']);
    expect(committedInterrupts).toEqual([{ responseId: 'resp_test_2', outputItemIds: ['item_done_0'] }]);
    expect(interruptTimeline).toEqual(['commit-start', 'commit-done', 'sent-incomplete']);
    // Pure cancellation: no business interrupt command was smuggled inside AbortSignal.reason.
    expect(abortSignalReasons.length).toBeGreaterThanOrEqual(1);

    // 3. Pre-stream error delivers retry-after and evicts previous_response_id.
    const sock3 = makeFakeSocket();
    turnMode = 'pre-stream-error';
    handlers.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        model: 'gpt-4o',
        previous_response_id: 'resp_prev_99',
        input: 'follow up',
      }),
    }, sock3.socket);
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(sock3.sent).toHaveLength(1);
    expect(sock3.sent[0]).toMatchObject({
      type: 'error',
      status: 429,
      headers: { 'retry-after': '7' },
      error: { code: 'rate_limit_exceeded', message: 'slow down' },
    });
    expect(evicted).toContainEqual({ apiKeyId: 'key_ws', id: 'resp_prev_99' });

    // Close socket and ensure the single lifetime waitUntil promise drains every background dump write cleanly.
    handlers.onClose({}, sock3.socket);
    await Promise.all(lifetimePromises);

    expect(bgErrors).toEqual([]);
    expect(stubs.stored).toHaveLength(3);
    expect(stubs.stored[0]?.record.meta.method).toBe('WS');
    expect(stubs.stored[0]?.record.response.body.type).toBe('stream');
  });

  it('delivers structured notification/failed events on terminal Err, reports usage panics while persisting dumps, and forwards post-interrupt pull panics', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const repo = new InMemoryRepo();
    const user = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_ws_err',
      userId: user.id,
      name: 'ws-err',
      key: 'sk-ws-err',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);

    const evicted: Array<{ apiKeyId: string; id: string }> = [];
    const session: OpenAIResponsesWsSession = {
      createStore: () => ({}),
      evictSnapshot: (apiKeyId, id) => { evicted.push({ apiKeyId, id }); },
      commitInterruptedSnapshot: async () => {},
    };

    const usagePanic = new Error('ws usage deferred panic');
    const postInterruptPanic = new Error('ws pull panic after interrupt');
    let releasePull!: () => void;
    let pullWaiting!: () => void;
    const pullWaitingPromise = new Promise<void>(resolve => { pullWaiting = resolve; });

    type Mode = 'structured-failure' | 'usage-panic' | 'interrupt-then-panic';
    let mode: Mode = 'structured-failure';

    const space = chatOperationFacts<'openaiResponses', OpenAIResponsesWebSocketDelivery>();
    const entry: OpenAIResponsesWebSocketEntry = asEntry(space.compose('ws-err-entry', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<OpenAIResponsesWebSocketDelivery>(),
        'ws.responseId': required<string>(),
        'ws.session': required<OpenAIResponsesWsSession>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: space.defineStage({
        name: 'ws-err-stub',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            'serve.startedAt': required<number>(),
            auth: required<GatewayAuth>(),
            requestedModel: required<string>(),
            payload: required<CanonicalOpenAIResponsesPayload>(),
            delivery: required<OpenAIResponsesWebSocketDelivery>(),
            'ws.responseId': required<string>(),
            'ws.session': required<OpenAIResponsesWsSession>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiResponses'>>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (facts, scope) => {
          const responseId = facts['ws.responseId'];
          if (mode === 'structured-failure') {
            const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  type: 'response.created',
                  sequence_number: 0,
                  response: makeResponseResource(responseId, 'in_progress'),
                },
              };
              yield {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error('upstream failed cleanly'),
                  event: {
                    notification: {
                      type: 'error',
                      sequence_number: 1,
                      code: 'server_error',
                      message: 'upstream failed cleanly',
                    },
                    failed: {
                      type: 'response.failed',
                      sequence_number: 2,
                      response: {
                        id: 'resp_raw_upstream_id',
                        object: 'response',
                        status: 'failed',
                        output: [],
                        error: { code: 'server_error', message: 'upstream failed cleanly' },
                      },
                    },
                  },
                },
              };
            });
            return {
              http: { status: 200, headers: [], body: null, startedAt: performance.now() },
              outcome: { kind: 'stream' as const, stream },
            };
          }

          if (mode === 'usage-panic') {
            const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  type: 'response.created',
                  sequence_number: 0,
                  response: makeResponseResource(responseId, 'in_progress'),
                },
              };
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 1,
                  response: makeResponseResource(responseId, 'completed'),
                },
              };
            });
            return {
              http: { status: 200, headers: [], body: null, startedAt: performance.now() },
              outcome: { kind: 'stream' as const, stream },
              usage: scope.createDeferred(async () => { throw usagePanic; }),
            };
          }

          const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                type: 'response.created',
                sequence_number: 0,
                response: makeResponseResource(responseId, 'in_progress'),
              },
            };
            pullWaiting();
            await new Promise<void>(resolve => { releasePull = resolve; });
            throw postInterruptPanic;
          });
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'stream' as const, stream },
          };
        },
      }),
    }));

    const lifetimePromises: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const c = await makeFakeContext(repo, apiKey, user);
    let idCounter = 0;
    const handlers = createOpenAIResponsesWebSocketEvents(c, {
      entry,
      plugins: {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      createSession: () => session,
      repo,
      runtimeLocation: 'TEST',
      keepAliveIntervalMs: 500,
      waitUntil: work => { lifetimePromises.push(work); },
      reauthenticate: async () => true,
      createResponseId: () => `resp_err_${++idCounter}`,
      onBackgroundError: err => { bgErrors.push(err); },
    });

    // 1. Terminal Err carrying { notification, failed } delivers both frames, rewrites failed.response.id, marks dump 500/failed, and evicts previous_response_id.
    const sock1 = makeFakeSocket();
    mode = 'structured-failure';
    handlers.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        event_id: 'ev_fail',
        model: 'gpt-4o',
        previous_response_id: 'resp_prev_fail',
        input: 'hi',
      }),
    }, sock1.socket);
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(sock1.sent.map(m => m.type)).toEqual(['response.created', 'error', 'response.failed']);
    expect(sock1.sent[1]).toMatchObject({ type: 'error', event_id: 'ev_fail', message: 'upstream failed cleanly' });
    expect(sock1.sent[2]).toMatchObject({
      type: 'response.failed',
      event_id: 'ev_fail',
      response: { id: 'resp_err_1', status: 'failed' },
    });
    expect(evicted).toContainEqual({ apiKeyId: 'key_ws_err', id: 'resp_prev_fail' });

    // 2. usageRead rejection reaches onBackgroundError while dump still persists cleanly.
    const sock2 = makeFakeSocket();
    mode = 'usage-panic';
    handlers.onMessage({
      data: JSON.stringify({ type: 'response.create', model: 'gpt-4o', input: 'hi' }),
    }, sock2.socket);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(sock2.sent.map(m => m.type)).toEqual(['response.created', 'response.completed']);
    expect(bgErrors).toContain(usagePanic);

    // 3. In-flight cursor.next() panic after response.interrupt reaches onBackgroundError rather than being swallowed.
    const sock3 = makeFakeSocket();
    mode = 'interrupt-then-panic';
    handlers.onMessage({
      data: JSON.stringify({ type: 'response.create', model: 'gpt-4o', input: 'hi' }),
    }, sock3.socket);
    await pullWaitingPromise;
    handlers.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        response_id: 'resp_err_3',
        mode: 'discard_partial_items',
      }),
    }, sock3.socket);
    await new Promise(resolve => setTimeout(resolve, 30));
    releasePull();
    await new Promise(resolve => setTimeout(resolve, 30));

    handlers.onClose({}, sock3.socket);
    await Promise.all(lifetimePromises);

    expect(bgErrors).toContain(postInterruptPanic);
    expect(stubs.stored).toHaveLength(3);
    expect(stubs.stored[0]?.record.meta.status).toBe(500);
    expect(stubs.stored[0]?.record.meta.error).toMatchObject({ kind: 'failed' });
    expect(stubs.stored[1]?.record.meta.status).toBe(200);
  });
});
