import { Hono, type ExecutionContext } from 'hono';
import { describe, expect, test, vi } from 'vitest';

import { createApp } from '../../../src/app.ts';
import {
  openaiResponsesWebSocketFacts,
} from '../../../src/data-plane/pipelines/chat/common/facts.ts';
import type {
  OpenAIResponsesWebSocketEntry,
  OpenAIResponsesWebSocketEntryInput,
  OpenAIResponsesWebSocketEntryOutput,
} from '../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import type { SelectedCandidate, UsageEntry } from '../../../src/data-plane/pipelines/common/facts.ts';
import {
  createOpenAIResponsesWebSocketEvents,
  type OpenAIResponsesWebSocketSocket,
} from '../../../src/data-plane/websocket/serve-openai-responses-ws.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import type { AuthedContext, AuthVars } from '../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../src/repo/types.ts';
import { upstreamPluginsMap } from '../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { copilotModels, setupAppTest, sseOpenAIResponsesResponse, warmModelsForTest } from '../../test-utils/app.ts';
import { installWorkerWebSocketRuntime, type TestWorkerWebSocket } from '../../test-utils/worker-websocket.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const makeApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_ws_host',
  userId: 1,
  name: 'ws-host-key',
  key: 'raw_ws_host_key',
  serverSecret: '00'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: null,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

const makeUser = (): User => ({
  id: 1,
  username: 'admin',
  passwordHash: null,
  isAdmin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
});

const makeWsEntry = (
  name: string,
  execute: (
    facts: OpenAIResponsesWebSocketEntryInput,
    scope: Parameters<Parameters<typeof openaiResponsesWebSocketFacts.defineStage>[0]['execute']>[1],
  ) => Promise<OpenAIResponsesWebSocketEntryOutput>,
): OpenAIResponsesWebSocketEntry => {
  const stage = openaiResponsesWebSocketFacts.defineStage({
    name,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<{ readonly createdAt: number }>(),
        'ws.responseId': required<string>(),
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
    execute: execute as never,
  });

  return asEntry(openaiResponsesWebSocketFacts.compose(`test:${name}`, {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      requestedModel: required<string>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      delivery: required<{ readonly createdAt: number }>(),
      'ws.responseId': required<string>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: stage,
  }));
};

const createFakeContext = async (apiKey: ApiKey, user: User): Promise<AuthedContext> => {
  let captured!: AuthedContext;
  const app = new Hono<{ Variables: AuthVars }>();
  app.get('/v1/responses', c => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    captured = c;
    return c.text('ok');
  });
  await app.request('/v1/responses', { headers: { upgrade: 'websocket', authorization: `Bearer ${apiKey.key}` } });
  return captured;
};

const createMockSocket = () => {
  const sent: Record<string, unknown>[] = [];
  let readyState = 1;
  const socket: OpenAIResponsesWebSocketSocket = {
    get readyState() { return readyState; },
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
  };
  return {
    socket,
    sent,
    closeSocket: () => { readyState = 3; },
  };
};

const createWaitUntilHarness = () => {
  const pending: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>): void => {
    pending.push(Promise.resolve(work));
  };
  const drain = async (): Promise<void> => {
    await Promise.all(pending);
  };
  return { waitUntil, drain };
};

const waitForCondition = async (predicate: () => boolean, timeoutMs = 1_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for WebSocket condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

describe('serveOpenAIResponsesWebSocket', () => {
  test('parses each client message with JSON.parse exactly once and bounds terminalResponseIds FIFO', async () => {
    const repo = new InMemoryRepo();
    const user = makeUser();
    const apiKey = makeApiKey();
    await repo.users.save(user);
    await repo.apiKeys.save(apiKey);
    const c = await createFakeContext(apiKey, user);
    const { socket, sent } = createMockSocket();
    const { waitUntil, drain } = createWaitUntilHarness();
    const signals: AbortSignal[] = [];

    let turnCounter = 0;
    const entry = makeWsEntry('simple-turns', async (facts, scope) => {
      signals.push(scope.signal);
      const responseId = facts['ws.responseId'];
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield {
          ok: true,
          value: {
            type: 'response.created',
            sequence_number: 0,
            response: {
              id: responseId,
              object: 'response',
              model: facts.payload.model,
              status: 'in_progress',
              output: [],
              error: null,
              incomplete_details: null,
            },
          },
        };
        yield {
          ok: true,
          value: {
            type: 'response.completed',
            sequence_number: 1,
            response: {
              id: responseId,
              object: 'response',
              model: facts.payload.model,
              status: 'completed',
              output: [],
              error: null,
              incomplete_details: null,
            },
          },
        };
      });
      return { http: null, outcome: { kind: 'stream', stream } };
    });

    const events = createOpenAIResponsesWebSocketEvents(c, {
      entry,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
      maxTerminalResponseIds: 2,
      createResponseId: () => `resp_${++turnCounter}`,
    });

    // Spy on JSON.parse strictly during onMessage delivery of one create frame.
    const parseSpy = vi.spyOn(JSON, 'parse');
    const createFrame = JSON.stringify({
      type: 'response.create',
      model: 'gpt-test',
      input: 'hello 1',
    });
    parseSpy.mockClear();
    events.onMessage({ data: createFrame }, socket);
    // Socket's mock send() calls JSON.parse too, so inspect calls matching createFrame.
    await waitForCondition(() => sent.some(m => m.type === 'response.completed'));
    const createParses = parseSpy.mock.calls.filter(([arg]) => arg === createFrame);
    expect(createParses).toHaveLength(1);
    parseSpy.mockRestore();

    // Run 2 more turns so resp_1 is evicted from the FIFO cap of 2 (keeping resp_2 and resp_3).
    events.onMessage({ data: JSON.stringify({ type: 'response.create', model: 'gpt-test', input: 'hello 2' }) }, socket);
    await waitForCondition(() => sent.filter(m => m.type === 'response.completed').length === 2);
    events.onMessage({ data: JSON.stringify({ type: 'response.create', model: 'gpt-test', input: 'hello 3' }) }, socket);
    await waitForCondition(() => sent.filter(m => m.type === 'response.completed').length === 3);

    // Every completed turn called host.abort(call).discard() before closing.
    expect(signals.every(signal => signal.aborted)).toBe(true);

    const beforeInterruptCount = sent.length;
    // Interrupting resp_2 (still within FIFO cap) is silently ignored (already terminal).
    events.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        response_id: 'resp_2',
        mode: 'discard_partial_items',
      }),
    }, socket);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sent).toHaveLength(beforeInterruptCount);

    // Interrupting evicted resp_1 yields response_not_found, proving bounded FIFO eviction.
    events.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        response_id: 'resp_1',
        mode: 'discard_partial_items',
      }),
    }, socket);
    await waitForCondition(() => sent.some(m => m.type === 'error'));
    expect(sent.at(-1)).toMatchObject({
      type: 'error',
      status: 400,
      error: { code: 'response_not_found' },
    });

    events.onClose({}, socket);
    await drain();
  });

  test('handles graceful response.interrupt via explicit turn state and pure host.abort(call)', async () => {
    const repo = new InMemoryRepo();
    const user = makeUser();
    const apiKey = makeApiKey();
    await repo.users.save(user);
    await repo.apiKeys.save(apiKey);
    const c = await createFakeContext(apiKey, user);
    const { socket, sent } = createMockSocket();
    const { waitUntil, drain } = createWaitUntilHarness();

    let stageSignal: AbortSignal | undefined;
    let releaseSecondEvent!: () => void;
    const secondEventGate = new Promise<void>(resolve => { releaseSecondEvent = resolve; });
    const commitInterruptedSnapshot = vi.fn(async () => undefined);

    const entry = makeWsEntry('interruptible-turn', async (facts, scope) => {
      stageSignal = scope.signal;
      const responseId = facts['ws.responseId'];
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield {
          ok: true,
          value: {
            type: 'response.created',
            sequence_number: 0,
            response: {
              id: responseId,
              object: 'response',
              model: facts.payload.model,
              status: 'in_progress',
              output: [],
              error: null,
              incomplete_details: null,
            },
          },
        };
        yield {
          ok: true,
          value: {
            type: 'response.output_item.added',
            sequence_number: 1,
            output_index: 0,
            item: {
              id: 'msg_pending_1',
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
        };
        await secondEventGate;
      });
      return { http: null, outcome: { kind: 'stream', stream } };
    });

    const events = createOpenAIResponsesWebSocketEvents(c, {
      entry,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
      createResponseId: () => 'resp_int_1',
      createSession: () => ({
        createStore: () => { throw new Error('unused'); },
        evictSnapshot: () => undefined,
        commitInterruptedSnapshot,
      }),
    });

    events.onMessage({
      data: JSON.stringify({ type: 'response.create', model: 'gpt-test', input: 'hi' }),
    }, socket);
    await waitForCondition(() => sent.some(m => m.type === 'response.output_item.added'));

    events.onMessage({
      data: JSON.stringify({
        type: 'response.interrupt',
        event_id: 'evt_int',
        response_id: 'resp_int_1',
        mode: 'discard_partial_items',
      }),
    }, socket);

    await waitForCondition(() => sent.some(m => m.type === 'response.incomplete'));
    releaseSecondEvent();

    expect(stageSignal?.aborted).toBe(true);
    // Pure host.abort(call) with no smuggled interrupt command object in AbortSignal.reason.
    expect(stageSignal?.reason).toBeInstanceOf(DOMException);
    expect(commitInterruptedSnapshot).toHaveBeenCalledWith('resp_int_1', []);
    expect(sent.map(m => m.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.interrupt.accepted',
      'response.output_item.interrupted',
      'response.incomplete',
    ]);
    expect(sent[3]).toMatchObject({
      type: 'response.output_item.interrupted',
      response_id: 'resp_int_1',
      item_id: 'msg_pending_1',
      output_index: 0,
    });
    expect(sent[4]).toMatchObject({
      type: 'response.incomplete',
      response: {
        id: 'resp_int_1',
        status: 'incomplete',
        incomplete_details: { reason: 'interrupted' },
      },
    });

    events.onClose({}, socket);
    await drain();
  });

  test('skips 502/503 error dump when connection aborted, and handles mid-stream panic symmetrically', async () => {
    const repo = new InMemoryRepo();
    const user = makeUser();
    const apiKey = makeApiKey({ dumpRetentionSeconds: 3600 });
    await repo.users.save(user);
    await repo.apiKeys.save(apiKey);
    const { stored } = installDumpStubs(initDumpStore, initDumpBroker);

    // Case 1: outcome.kind === 'error' (502) after connection closed -> aborts call & skips 502 dump.
    const c1 = await createFakeContext(apiKey, user);
    const { socket: sock1, sent: sent1 } = createMockSocket();
    const harness1 = createWaitUntilHarness();
    let releaseErrorOutcome!: () => void;
    const errorGate = new Promise<void>(resolve => { releaseErrorOutcome = resolve; });
    let errTurnSignal: AbortSignal | undefined;

    const errorEntry = makeWsEntry('aborted-502', async (_facts, scope) => {
      errTurnSignal = scope.signal;
      await errorGate;
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: { source: 'upstream', status: 502, body: { error: { message: 'upstream dropped' } } },
        },
      };
    });

    const events1 = createOpenAIResponsesWebSocketEvents(c1, {
      entry: errorEntry,
      plugins: new Map(),
      repo,
      waitUntil: harness1.waitUntil,
      runtimeLocation: 'TEST',
    });

    events1.onMessage({ data: JSON.stringify({ type: 'response.create', model: 'gpt-test', input: 'hi' }) }, sock1);
    await waitForCondition(() => errTurnSignal !== undefined);
    events1.onClose({}, sock1);
    releaseErrorOutcome();
    await harness1.drain();

    expect(errTurnSignal?.aborted).toBe(true);
    expect(sent1).toEqual([]);
    expect(stored.filter(entry => entry.keyId === apiKey.id)).toHaveLength(0);

    // Case 2: mid-stream panic -> logs original panic, marks dump failed, emits 500 error frame, aborts call.
    const c2 = await createFakeContext(apiKey, user);
    const { socket: sock2, sent: sent2 } = createMockSocket();
    const harness2 = createWaitUntilHarness();
    const loggedPanics: unknown[] = [];
    const panicBoom = new Error('mid-stream ws boom');
    let panicTurnSignal: AbortSignal | undefined;

    const panicEntry = makeWsEntry('mid-stream-panic', async (facts, scope) => {
      panicTurnSignal = scope.signal;
      const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
        yield {
          ok: true,
          value: {
            type: 'response.created',
            sequence_number: 0,
            response: {
              id: facts['ws.responseId'],
              object: 'response',
              model: facts.payload.model,
              status: 'in_progress',
              output: [],
              error: null,
              incomplete_details: null,
            },
          },
        };
        throw panicBoom;
      });
      return { http: null, outcome: { kind: 'stream', stream } };
    });

    const events2 = createOpenAIResponsesWebSocketEvents(c2, {
      entry: panicEntry,
      plugins: new Map(),
      repo,
      waitUntil: harness2.waitUntil,
      runtimeLocation: 'TEST',
      onPanic: err => { loggedPanics.push(err); },
    });

    events2.onMessage({ data: JSON.stringify({ type: 'response.create', model: 'gpt-test', input: 'hi' }) }, sock2);
    await waitForCondition(() => sent2.some(m => m.type === 'error'));
    events2.onClose({}, sock2);
    await harness2.drain();

    expect(panicTurnSignal?.aborted).toBe(true);
    expect(loggedPanics).toEqual([panicBoom]);
    expect(sent2.at(-1)).toMatchObject({
      type: 'error',
      status: 500,
      error: { message: 'mid-stream ws boom' },
    });
    const dumps = stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.meta.error?.kind).toBe('failed');
  });

  test('forwards translated Ok-frame error without spurious missing-terminal frame, evicts previous_response_id, marks dump failed, and attaches debug fields on transport Err', async () => {
    const repo = new InMemoryRepo();
    const user = makeUser();
    const apiKey = makeApiKey({ dumpRetentionSeconds: 3600 });
    await repo.users.save(user);
    await repo.apiKeys.save(apiKey);
    const { stored } = installDumpStubs(initDumpStore, initDumpBroker);

    // Case 1: Translated Ok-frame `{ type: 'error', ... }` followed by clean EOF.
    const c1 = await createFakeContext(apiKey, user);
    const { socket: sock1, sent: sent1 } = createMockSocket();
    const harness1 = createWaitUntilHarness();
    const evicted1: Array<readonly [string, string]> = [];

    const translatedErrorEntry = makeWsEntry('translated-ok-error', async (facts, scope) => ({
      http: null,
      outcome: {
        kind: 'stream',
        stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
          yield {
            ok: true,
            value: {
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: facts['ws.responseId'],
                object: 'response',
                model: facts.payload.model,
                status: 'in_progress',
                output: [],
                error: null,
                incomplete_details: null,
              },
            },
          };
          yield {
            ok: true,
            value: {
              type: 'error',
              sequence_number: 1,
              code: 'overloaded_error',
              message: 'translated ws overload',
              param: null,
            },
          };
        }),
      },
    }));

    const events1 = createOpenAIResponsesWebSocketEvents(c1, {
      entry: translatedErrorEntry,
      plugins: new Map(),
      repo,
      waitUntil: harness1.waitUntil,
      runtimeLocation: 'TEST',
      createSession: () => ({
        createStore: () => { throw new Error('unused'); },
        evictSnapshot: (keyId, responseId) => { evicted1.push([keyId, responseId]); },
        commitInterruptedSnapshot: async () => undefined,
      }),
    });

    events1.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        model: 'gpt-test',
        previous_response_id: 'resp_prev_1',
        input: 'hello',
      }),
    }, sock1);
    await waitForCondition(() => sent1.some(m => m.type === 'error'));
    await new Promise(resolve => setTimeout(resolve, 20));
    events1.onClose({}, sock1);
    await harness1.drain();

    expect(sent1.map(m => m.type)).toEqual(['response.created', 'error']);
    expect(sent1[1]).toMatchObject({
      type: 'error',
      sequence_number: 1,
      code: 'overloaded_error',
      message: 'translated ws overload',
    });
    expect(evicted1).toEqual([[apiKey.id, 'resp_prev_1']]);
    const dumps1 = stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps1).toHaveLength(1);
    expect(dumps1[0]!.meta.error).toMatchObject({
      kind: 'failed',
      reason: 'translated ws overload',
    });

    // Case 2: Mid-stream non-wire transport Err attaches `provider_specific_fields` debug details.
    const c2 = await createFakeContext(apiKey, user);
    const { socket: sock2, sent: sent2 } = createMockSocket();
    const harness2 = createWaitUntilHarness();

    const transportErrEntry = makeWsEntry('mid-stream-transport-err', async (facts, scope) => ({
      http: null,
      outcome: {
        kind: 'stream',
        stream: scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
          yield {
            ok: true,
            value: {
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: facts['ws.responseId'],
                object: 'response',
                model: facts.payload.model,
                status: 'in_progress',
                output: [],
                error: null,
                incomplete_details: null,
              },
            },
          };
          yield {
            ok: false,
            error: {
              kind: 'transport',
              message: 'upstream socket reset',
              cause: new Error('ECONNRESET'),
            },
          };
        }),
      },
    }));

    const events2 = createOpenAIResponsesWebSocketEvents(c2, {
      entry: transportErrEntry,
      plugins: new Map(),
      repo,
      waitUntil: harness2.waitUntil,
      runtimeLocation: 'TEST',
    });

    events2.onMessage({
      data: JSON.stringify({
        type: 'response.create',
        model: 'gpt-test',
        input: 'hello',
      }),
    }, sock2);
    await waitForCondition(() => sent2.some(m => m.type === 'error'));
    events2.onClose({}, sock2);
    await harness2.drain();

    expect(sent2.at(-1)).toMatchObject({
      type: 'error',
      status: 500,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'upstream socket reset',
        provider_specific_fields: expect.objectContaining({
          stack: expect.any(String),
        }),
      },
    });
  });

  test('chains previous_response_id end-to-end on the Codex OpenAI Responses WebSocket route', async () => {
    const { apiKey, repo } = await setupAppTest();
    const app = createApp({
      plugins: upstreamPluginsMap,
      resolveRuntime: () => ({ repo, waitUntil: () => undefined }),
    });
    const upstreamBodies: unknown[] = [];
    let turn = 0;

    const waitForMessages = async (
      socket: TestWorkerWebSocket,
      done: (messages: readonly Record<string, unknown>[]) => boolean,
    ): Promise<readonly Record<string, unknown>[]> => {
      const messages: Record<string, unknown>[] = [];
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          socket.removeEventListener('message', onMessage);
          reject(new Error(`Timed out waiting for WebSocket messages; received ${JSON.stringify(messages)}`));
        }, 1_000);
        const onMessage = (event: Event): void => {
          messages.push(JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>);
          if (!done(messages)) return;
          clearTimeout(timeout);
          socket.removeEventListener('message', onMessage);
          resolve(messages);
        };
        socket.addEventListener('message', onMessage);
      });
    };

    const isTerminal = (m: Record<string, unknown>): boolean =>
      m.type === 'response.completed' || m.type === 'response.failed' || m.type === 'response.incomplete';

    await withMockedFetch(
      async request => {
        const url = new URL(request.url);
        if (url.hostname === 'update.code.visualstudio.com') return jsonResponse(['1.110.1']);
        if (url.pathname === '/copilot_internal/v2/token') {
          return jsonResponse({ token: 'test-copilot-token', expires_at: 4102444800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
        }
        if (url.pathname === '/models') {
          return jsonResponse(copilotModels([{ id: 'gpt-direct-responses', supported_endpoints: ['/responses'] }]));
        }
        if (url.pathname === '/responses') {
          upstreamBodies.push(JSON.parse(await request.text()));
          turn += 1;
          return sseOpenAIResponsesResponse({
            id: `resp_codex_ws_${turn}`,
            object: 'response',
            model: 'gpt-direct-responses',
            status: 'completed',
            output: [{
              id: `assistant_codex_ws_${turn}`,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: `codex ws answer ${turn}`, annotations: [] }],
            }],
          });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const runtime = installWorkerWebSocketRuntime();
        try {
          await warmModelsForTest();
          const executionCtx = {
            waitUntil: () => {},
            passThroughOnException: () => {},
            props: {},
          } satisfies ExecutionContext;
          const upgrade = await app.fetch(new Request('https://example.test/azure-api.codex/responses', {
            method: 'GET',
            headers: {
              upgrade: 'websocket',
              authorization: `Bearer ${apiKey.key}`,
            },
          }), {}, executionCtx);
          expect(upgrade.status).toBe(101);
          const client = runtime.pairs.at(-1)!.client;

          const first = waitForMessages(client, msgs => msgs.some(isTerminal));
          client.send(JSON.stringify({
            type: 'response.create',
            response: { model: 'gpt-direct-responses', input: 'codex first', store: false },
          }));
          const firstMsgs = await first;
          const firstId = (firstMsgs.find(isTerminal) as { response: { id: string } }).response.id;
          expect(firstId).not.toBe('resp_codex_ws_1');

          const second = waitForMessages(client, msgs => msgs.some(isTerminal));
          client.send(JSON.stringify({
            type: 'response.create',
            response: {
              model: 'gpt-direct-responses',
              previous_response_id: firstId,
              input: 'codex second',
              store: false,
            },
          }));
          const secondMsgs = await second;
          const secondId = (secondMsgs.find(isTerminal) as { response: { id: string } }).response.id;
          expect(secondId).not.toBe(firstId);
        } finally {
          runtime.restore();
        }
      },
    );

    const secondBody = upstreamBodies[1] as { previous_response_id?: unknown; input: Array<{ type: string; role?: string; content?: unknown }> };
    expect(secondBody.previous_response_id).toBeUndefined();
    expect(secondBody.input.map(item => [item.type, item.role, item.content])).toEqual([
      ['message', 'user', 'codex first'],
      ['message', 'assistant', [{ type: 'output_text', text: 'codex ws answer 1', annotations: [] }]],
      ['message', 'user', 'codex second'],
    ]);
  });
});
