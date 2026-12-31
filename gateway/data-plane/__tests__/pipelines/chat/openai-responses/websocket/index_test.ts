import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { servePipelineWebSocket } from '../../../../../src/hosts/websocket.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../../../../src/pipelines/chat/openai-responses/lib/items.ts';
import {
  INTERRUPT_GRACEFUL_ACK_TIMEOUT_MS,
  KEEP_ALIVE_EVENT_TYPE,
  tryParseInterruptControlMessage,
} from '../../../../../src/pipelines/chat/openai-responses/websocket/lib/protocol.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  wsTextMessage,
} from '../../../../../src/pipelines/common/index.ts';
import { WEBSOCKET_INBOUND_PACK_STAGE_GRACE_MS } from '../../../../../src/pipelines/common/lib/inbound-offload.ts';
import { getCompiledWebSocketPipeline } from '../../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey, type TestPipelineEnv } from '../../../common/test-fixtures.ts';
import {
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../fixtures.ts';
import { SqlRepo, type Repo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import {
  type AuthVars,
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  initWebSocketUpgradeResolver,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { HttpTransportError } from '@floway-dev/http';
import { jsonReplayableBody } from '@floway-dev/json';
import { isLazyText, unspillAllLazyText, type TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import {
  initEnv,
  initExternalResourceFetcher,
  initRuntimeKind,
  type FileStore,
} from '@floway-dev/platform';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore, withMockedFetch } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

class TrackingFileStore extends MemoryFileStore {
  private readonly liveKeys = new Set<string>();

  keys(): string[] {
    return [...this.liveKeys];
  }

  override async put(key: string, body: Uint8Array): Promise<void> {
    await super.put(key, body);
    this.liveKeys.add(key);
  }

  override async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    await super.putStream(key, body);
    this.liveKeys.add(key);
  }

  override async deleteKeys(keys: readonly string[]): Promise<void> {
    await super.deleteKeys(keys);
    for (const key of keys) this.liveKeys.delete(key);
  }
}

// Capture unmocked timer functions so frame waits keep a real wall-clock
// timeout even while a test fakes `setTimeout`/`Date` for keepalive checks.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const waitForCondition = async (
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise<void>(resolve => { realSetTimeout(resolve, 5); });
  }
};

interface FakeWsHarness {
  readonly sent: Record<string, unknown>[];
  readonly closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }>;
  readonly sendClient: (payload: unknown) => void;
  readonly sendRaw: (data: string | Uint8Array) => void;
  readonly waitFor: (
    predicate: () => boolean,
    label?: string | (() => string),
    timeoutMs?: number,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly bg: Promise<unknown>[];
}

const openFakeWebSocket = async (args: {
  readonly env: TestPipelineEnv<Repo>;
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
    c.set('clientSettings', env.services.auth.clientSettings);
    return await next();
  });
  app.get('/v1/responses', c => servePipelineWebSocket(c, { entry: getCompiledWebSocketPipeline() }));

  const upgradeRes = await app.fetch(new Request('https://gateway.test/v1/responses', {
    method: 'GET',
    headers: { upgrade: 'websocket', authorization: `Bearer ${env.services.auth.apiKey.key}` },
  }));
  expect(upgradeRes.status).toBe(200);
  expect(upgradeRes.headers.get(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER)).toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
  expect(capturedHandlers).not.toBeNull();

  const sent: Record<string, unknown>[] = [];
  const closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];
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
    close: (code, reason) => {
      closeCalls.push({ code, reason });
      notifyWaiters();
    },
  };

  return {
    sent,
    closeCalls,
    bg,
    sendClient: payload => {
      capturedHandlers!.onMessage({ data: JSON.stringify(payload) }, socket);
    },
    sendRaw: data => {
      capturedHandlers!.onMessage({ data }, socket);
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

const DISABLED_WEB_SEARCH_CONFIG: WebSearchConfig = {
  backend: 'disabled',
  tavily: { apiKey: '' },
  microsoftWebIq: { apiKey: '' },
  jina: { apiKey: '' },
  deepseek: { apiKey: '' },
  passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
};

describe('OpenAI Responses WebSocket pipeline and host controller', () => {
  it('shares a page within a tool loop and rechecks both pages and settings on the next WebSocket turn', async () => {
    const env = createTestPipelineEnv();
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await env.repo.webSearchConfig.save({ ...DISABLED_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
    const model = 'gpt-test';
    await seedUpstreamModel(env.repo, { model: { id: model, options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) } });
    const url = 'https://example.com/docs';
    const inputs: CanonicalOpenAIResponsesPayload<TextValue>['input'][] = [];
    let fetched = 0;
    await withMockedFetch(async request => {
      expect(request.url).toBe('https://api.tavily.com/extract');
      expect(await request.json()).toMatchObject({ urls: [url] });
      fetched += 1;
      return Response.json({ results: [{ url, raw_content: `page ${fetched} needle` }] });
    }, async () => await withStubResponses({
      onGenerate: async ({ payload }) => {
        const step = inputs.length % 3;
        inputs.push(payload.input);
        const events = step === 2
          ? makeSimpleResponseEvents({ responseId: `resp_final_${inputs.length}`, messageId: `msg_${inputs.length}` })
          : openaiResponsesResultToEvents({
              id: `resp_call_${inputs.length}`,
              object: 'response',
              model,
              status: 'completed',
              output: [{
                type: 'function_call',
                id: `fc_${inputs.length}`,
                call_id: `call_${inputs.length}`,
                name: 'web_search',
                arguments: JSON.stringify(step === 0 ? { open: [{ ref_id: url }] } : { find: [{ ref_id: url, pattern: 'needle' }] }),
                status: 'completed',
              }],
              error: null,
              incomplete_details: null,
              usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21 },
            }).map(frame => frame.event);
        return { response: { kind: 'events', events: events.map(event => ok(event)) } };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      try {
        let previousId: string | undefined;
        for (const turn of [1, 2, 3]) {
          if (turn === 3) await env.repo.webSearchConfig.save(DISABLED_WEB_SEARCH_CONFIG);
          ws.sendClient({
            type: 'response.create', model, store: false, input: `Find on turn ${turn}`,
            tools: [{ type: 'web_search' }],
            ...(previousId !== undefined ? { previous_response_id: previousId } : {}),
          });
          await ws.waitFor(() => ws.sent.filter(m => m.type === 'response.completed').length === turn, 'search turn terminal');
          const terminal = ws.sent.filter(m => m.type === 'response.completed').at(-1) as { response: OpenAIResponsesResultEx };
          previousId = terminal.response.id;
          expect(previousId).toBeTruthy();
          expect(terminal.response.output.filter(item => item.type === 'web_search_call')).toMatchObject([
            { status: 'completed', action: { type: 'open_page', url } },
            { status: 'completed', action: { type: 'find_in_page', url, pattern: 'needle' } },
          ]);
          expect(fetched).toBe(Math.min(turn, 2));
          expect(inputs.at(-1)).toContainEqual(expect.objectContaining({
            type: 'function_call_output',
            call_id: `call_${3 * turn - 1}`,
            output: expect.stringContaining(turn === 3 ? url : `page ${turn} [needle]`),
          }));
        }
      } finally {
        await ws.close();
      }
    }));
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'fetch_page', requests: 2 }]);
  });

  it('serves multi-turn WebSocket previous_response_id with store:false and records DumpAccumulator method=WS', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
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

    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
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

  it('passes response.interrupt gracefully to an upstream producer, rewrites response_id, preserves real usage, and commits snapshot without aborting the turn', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let turnNumber = 0;
    let producerSignalAborted = false;
    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];

    await withStubResponses({
      onGenerate: async ({ payload }, scope) => {
        turnNumber++;
        seenPayloads.push(payload);
        if (turnNumber === 1) {
          return {
            response: {
              kind: 'generator',
              async *create(producer) {
                let releaseInterrupt!: () => void;
                const interruptArrived = new Promise<void>(resolve => { releaseInterrupt = resolve; });
                const unregister = scope.services.gracefulInterrupt?.register(callbacks => {
                  callbacks.onAccepted();
                  releaseInterrupt();
                });
                try {
                  yield ok({
                    type: 'response.created',
                    sequence_number: 0,
                    response: {
                      id: 'resp_up_graceful',
                      object: 'response',
                      model: 'gpt-test',
                      status: 'in_progress',
                      output: [],
                      error: null,
                      incomplete_details: null,
                    },
                  });
                  yield ok({
                    type: 'response.output_item.added',
                    sequence_number: 1,
                    output_index: 0,
                    item: {
                      type: 'message',
                      id: 'msg_graceful_partial',
                      role: 'assistant',
                      status: 'in_progress',
                      content: [],
                    },
                  });
                  await interruptArrived;
                  producerSignalAborted = producer.signal.aborted;
                  yield ok({
                    type: 'response.output_item.interrupted',
                    sequence_number: 2,
                    response_id: 'resp_up_graceful',
                    item_id: 'msg_graceful_partial',
                    output_index: 0,
                  });
                  yield ok({
                    type: 'response.incomplete',
                    sequence_number: 3,
                    response: {
                      id: 'resp_up_graceful',
                      object: 'response',
                      model: 'gpt-test',
                      status: 'incomplete',
                      output: [],
                      error: null,
                      incomplete_details: { reason: 'interrupted' },
                      usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
                    },
                  });
                } finally {
                  unregister?.();
                }
              },
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ text: 'Steered cleanly', messageId: 'msg_steered' }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: false,
        input: 'Start long generation',
      });
      await ws.waitFor(() => ws.sent.some(m =>
        m.type === 'response.output_item.added'
        && (m.item as { type?: string } | undefined)?.type === 'message'));
      const createdFrame = ws.sent.find(m => m.type === 'response.created') as { response: { id: string } };
      const responseId = createdFrame.response.id;

      ws.sendClient({
        type: 'response.interrupt',
        event_id: 'evt_graceful_1',
        response_id: responseId,
        mode: 'discard_partial_items',
      });

      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.incomplete'));

      const acceptedIndex = ws.sent.findIndex(m => m.type === 'response.interrupt.accepted');
      const interruptedItemIndex = ws.sent.findIndex(m => m.type === 'response.output_item.interrupted');
      const incompleteIndex = ws.sent.findIndex(m => m.type === 'response.incomplete');
      expect(acceptedIndex).toBeGreaterThan(-1);
      expect(interruptedItemIndex).toBeGreaterThan(acceptedIndex);
      expect(incompleteIndex).toBeGreaterThan(interruptedItemIndex);

      const acceptedFrame = ws.sent[acceptedIndex] as { response_id: string; event_id?: string };
      expect(acceptedFrame.response_id).toBe(responseId);
      expect(acceptedFrame.event_id).toBe('evt_graceful_1');

      const interruptedItem = ws.sent[interruptedItemIndex] as { response_id: string; item_id: string };
      expect(interruptedItem.response_id).toBe(responseId);
      expect(interruptedItem.item_id).toBe('msg_graceful_partial');

      const incompleteFrame = ws.sent[incompleteIndex] as {
        response: {
          id: string;
          incomplete_details: { reason: string };
          usage: { input_tokens: number; output_tokens: number; total_tokens: number };
        };
      };
      expect(incompleteFrame.response.id).toBe(responseId);
      expect(incompleteFrame.response.incomplete_details.reason).toBe('interrupted');
      expect(incompleteFrame.response.usage).toMatchObject({
        input_tokens: 40,
        output_tokens: 15,
        total_tokens: 55,
      });
      expect(producerSignalAborted).toBe(false);

      ws.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: false,
        previous_response_id: responseId,
        input: 'Follow-up steer',
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
      await ws.close();
    });

    const usageRows = await env.repo.usage.listAll();
    const inputTotal = usageRows.reduce(
      (sum, row) => sum + Number(row.metrics.find(m => m.metric === 'input_tokens')?.quantity ?? 0),
      0,
    );
    const outputTotal = usageRows.reduce(
      (sum, row) => sum + Number(row.metrics.find(m => m.metric === 'output_tokens')?.quantity ?? 0),
      0,
    );
    expect(inputTotal).toBe(40 + 12);
    expect(outputTotal).toBe(15 + 5);
    expect(seenPayloads).toHaveLength(2);
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Start long generation');
    expect(JSON.stringify(seenPayloads[1]!.input)).toContain('Follow-up steer');
  });

  it('escalates graceful interrupt to hard cancel on onRejected or ACK timeout, and emits interrupt.accepted before a racing response.completed', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo);

    let turn = 0;
    const abortObserved: boolean[] = [];

    await withStubResponses({
      onGenerate: async (_args, scope) => {
        turn++;
        const currentTurn = turn;
        return {
          response: {
            kind: 'generator',
            async *create(producer) {
              let releaseRace!: () => void;
              const raceTrigger = new Promise<void>(resolve => { releaseRace = resolve; });
              const unregister = scope.services.gracefulInterrupt?.register(callbacks => {
                if (currentTurn === 1) {
                  callbacks.onRejected();
                } else if (currentTurn === 3) {
                  // Racing completion: upstream emits response.completed without calling onAccepted.
                  releaseRace();
                }
                // currentTurn === 2 intentionally ignores interrupt to trigger ACK timeout.
              });
              try {
                yield ok({
                  type: 'response.created',
                  sequence_number: 0,
                  response: {
                    id: `resp_up_esc_${currentTurn}`,
                    object: 'response',
                    model: 'gpt-test',
                    status: 'in_progress',
                    output: [],
                    error: null,
                    incomplete_details: null,
                  },
                });
                yield ok({
                  type: 'response.output_item.added',
                  sequence_number: 1,
                  output_index: 0,
                  item: {
                    type: 'message',
                    id: `msg_esc_${currentTurn}`,
                    role: 'assistant',
                    status: 'in_progress',
                    content: [],
                  },
                });
                if (currentTurn === 3) {
                  await raceTrigger;
                  yield ok({
                    type: 'response.output_item.done',
                    sequence_number: 2,
                    output_index: 0,
                    item: {
                      type: 'message',
                      id: 'msg_esc_3',
                      role: 'assistant',
                      status: 'completed',
                      content: [{ type: 'output_text', text: 'Finished just in time', annotations: [] }],
                    },
                  });
                  yield ok({
                    type: 'response.completed',
                    sequence_number: 3,
                    response: {
                      id: 'resp_up_esc_3',
                      object: 'response',
                      model: 'gpt-test',
                      status: 'completed',
                      output: [{
                        type: 'message',
                        id: 'msg_esc_3',
                        role: 'assistant',
                        status: 'completed',
                        content: [{ type: 'output_text', text: 'Finished just in time', annotations: [] }],
                      }],
                      error: null,
                      incomplete_details: null,
                      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
                    },
                  });
                  return;
                }
                await new Promise<void>(resolve => {
                  if (producer.signal.aborted) {
                    resolve();
                    return;
                  }
                  producer.signal.addEventListener('abort', () => resolve(), { once: true });
                });
                abortObserved.push(producer.signal.aborted);
              } finally {
                unregister?.();
              }
            },
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });

      ws.sendClient({ type: 'response.create', model: 'gpt-test', store: false, input: 'Reject me' });
      await ws.waitFor(() => ws.sent.some(m =>
        m.type === 'response.output_item.added'
        && (m.item as { id?: string } | undefined)?.id === 'msg_esc_1'));
      const id1 = (ws.sent.find(m => m.type === 'response.created') as { response: { id: string } }).response.id;
      ws.sendClient({ type: 'response.interrupt', response_id: id1, mode: 'discard_partial_items' });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.incomplete'));
      expect(ws.sent.some(m => m.type === 'response.interrupt.accepted' && m.response_id === id1)).toBe(true);
      expect(ws.sent.some(m => m.type === 'response.output_item.interrupted' && m.item_id === 'msg_esc_1')).toBe(true);

      const beforeTurn2 = ws.sent.length;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        ws.sendClient({ type: 'response.create', model: 'gpt-test', store: false, input: 'Ignore me' });
        await ws.waitFor(() => ws.sent.slice(beforeTurn2).some(m =>
          m.type === 'response.output_item.added'
          && (m.item as { id?: string } | undefined)?.id === 'msg_esc_2'));
        const id2 = (ws.sent.slice(beforeTurn2).find(m => m.type === 'response.created') as { response: { id: string } }).response.id;
        ws.sendClient({ type: 'response.interrupt', response_id: id2, mode: 'discard_partial_items' });
        await vi.advanceTimersByTimeAsync(INTERRUPT_GRACEFUL_ACK_TIMEOUT_MS);
        await ws.waitFor(() => ws.sent.slice(beforeTurn2).some(m => m.type === 'response.incomplete'));
        expect(ws.sent.slice(beforeTurn2).some(m => m.type === 'response.interrupt.accepted' && m.response_id === id2)).toBe(true);
        expect(ws.sent.slice(beforeTurn2).some(m => m.type === 'response.output_item.interrupted' && m.item_id === 'msg_esc_2')).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      const beforeTurn3 = ws.sent.length;
      ws.sendClient({ type: 'response.create', model: 'gpt-test', store: false, input: 'Race me' });
      await ws.waitFor(() => ws.sent.slice(beforeTurn3).some(m =>
        m.type === 'response.output_item.added'
        && (m.item as { id?: string } | undefined)?.id === 'msg_esc_3'));
      const id3 = (ws.sent.slice(beforeTurn3).find(m => m.type === 'response.created') as { response: { id: string } }).response.id;
      ws.sendClient({ type: 'response.interrupt', response_id: id3, mode: 'discard_partial_items' });
      await ws.waitFor(() => ws.sent.slice(beforeTurn3).some(m => m.type === 'response.completed'));
      const turn3Frames = ws.sent.slice(beforeTurn3);
      const acceptedIdx = turn3Frames.findIndex(m => m.type === 'response.interrupt.accepted' && m.response_id === id3);
      const completedIdx = turn3Frames.findIndex(m => m.type === 'response.completed');
      expect(acceptedIdx).toBeGreaterThan(-1);
      expect(completedIdx).toBeGreaterThan(acceptedIdx);

      await ws.close();
    });

    expect(abortObserved).toEqual([true, true]);
  });

  it('skips full JSON parsing in tryParseInterruptControlMessage for response.create and oversized frames while detecting interrupts in any key order', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      expect(tryParseInterruptControlMessage(wsTextMessage('{"type":"response.create","model":"gpt-test","input":"hi"}'))).toBeUndefined();
      expect(tryParseInterruptControlMessage(wsTextMessage(`{"model":"gpt-test","input":"${'x'.repeat(70 * 1024)}","type":"response.create"}`))).toBeUndefined();
      expect(tryParseInterruptControlMessage({ kind: 'binary', bytes: new Uint8Array(70 * 1024) })).toBeUndefined();
      expect(parseSpy).not.toHaveBeenCalled();

      expect(tryParseInterruptControlMessage(wsTextMessage(JSON.stringify({
        response_id: 'resp_1',
        mode: 'discard_partial_items',
        type: 'response.interrupt',
      })))).toMatchObject({ type: 'response.interrupt', response_id: 'resp_1' });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('offloads >= 4 MiB WebSocket response.create frames across multi-turn store:false sessions, prunes retired packs while connected, and cleans up invalid frames', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const files = new TrackingFileStore();
    const env = createTestPipelineEnv({ auth: { apiKey }, fileStore: files });
    await env.repo.apiKeys.save(apiKey);
    await env.repo.siteSettings.save({ siteName: null, publicOrigin: null, offloadLargeRequestFields: true });
    await seedUpstreamModel(env.repo);

    const makeLargeDataUrl = (seed: number): string => {
      const raw = new Uint8Array(3_150_000);
      raw[0] = 0x89;
      raw[1] = 0x50;
      raw[2] = seed;
      return `data:image/png;base64,${Buffer.from(raw).toString('base64')}`;
    };
    const image1 = makeLargeDataUrl(1);
    const image2 = makeLargeDataUrl(2);

    const observedLazyCounts: number[] = [];
    const serializedInputs: unknown[] = [];

    const countLazy = (value: unknown): number => {
      if (isLazyText(value)) return 1;
      if (Array.isArray(value)) {
        let sum = 0;
        for (const entry of value) sum += countLazy(entry);
        return sum;
      }
      if (value !== null && typeof value === 'object') {
        let sum = 0;
        for (const entry of Object.values(value as Record<string, unknown>)) sum += countLazy(entry);
        return sum;
      }
      return 0;
    };

    const readBodyJson = async (value: unknown, fileStore: FileStore): Promise<unknown> => {
      const body = jsonReplayableBody(value, fileStore);
      const text = await new Response(body.open()).text();
      return JSON.parse(text) as unknown;
    };

    await withStubResponses({
      onGenerate: async ({ payload }, scope) => {
        observedLazyCounts.push(countLazy(payload.input));
        serializedInputs.push(await readBodyJson(payload.input, scope.services.fileStore));
        const turnIndex = observedLazyCounts.length;
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: `ws-offload-reply-${turnIndex}`,
              responseId: `resp_up_off_${turnIndex}`,
              messageId: `msg_off_${turnIndex}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });

      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_off_1',
        model: 'gpt-test',
        store: false,
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: image1 }],
        }],
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
      const resp1Id = (ws.sent.find(m => m.type === 'response.completed') as { response: { id: string } }).response.id;

      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_off_2',
        model: 'gpt-test',
        store: false,
        previous_response_id: resp1Id,
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: image2 }],
        }],
      });
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'response.completed').length === 2);

      const activePackKeys = () => files.keys().filter(k => k.startsWith('inbound-packs/'));
      expect(activePackKeys()).toHaveLength(2);

      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_off_3',
        model: 'gpt-test',
        store: false,
        input: 'Start clean without prior images',
      });
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'response.completed').length === 3);
      await waitForCondition(() => activePackKeys().length === 0, 'retired packs discarded while connected');

      ws.sendClient({
        type: 'response.unknown',
        event_id: 'evt_bad_type',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: image1 }] }],
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'error' && m.event_id === 'evt_bad_type'));

      ws.sendRaw(`{"type":"response.create","input":[{"type":"message","role":"user","content":[{"type":"input_image","image_url":"${image1}"}]}] TRUNCATED`);
      await ws.waitFor(() => ws.sent.filter(m => m.type === 'error').length === 2);
      await waitForCondition(() => activePackKeys().length === 0, 'invalid frame packs discarded');

      await ws.close();
    });

    expect(observedLazyCounts).toEqual([1, 2, 0]);
    expect(JSON.stringify(serializedInputs[0])).toContain(image1);
    expect(JSON.stringify(serializedInputs[1])).toContain(image1);
    expect(JSON.stringify(serializedInputs[1])).toContain(image2);
    expect(env.dumpStubs.stored).toHaveLength(3);
    expect(await env.repo.spilledFiles.claimCollectible('verify', Date.now() + 7_200_000, Date.now(), 10)).toEqual([]);
  });

  it('stream-copies offloaded WebSocket blobs into durable storage on store:true and respects offloadLargeRequestFields:false', async () => {
    const db = await createSqliteTestDb();
    const files = new TrackingFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey }, repo, fileStore: files });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await repo.siteSettings.save({ siteName: null, publicOrigin: null, offloadLargeRequestFields: true });
    await seedUpstreamModel(repo);

    const raw = new Uint8Array(3_150_000);
    raw[0] = 0x89;
    raw[1] = 0x50;
    const imageUrl = `data:image/png;base64,${Buffer.from(raw).toString('base64')}`;

    const seenPayloads: Array<{ readonly payload: CanonicalOpenAIResponsesPayload<TextValue>; readonly unspilled: unknown }> = [];
    await withStubResponses({
      onGenerate: async ({ payload }, scope) => {
        seenPayloads.push({
          payload,
          unspilled: await unspillAllLazyText(payload.input, scope.services.fileStore),
        });
        const n = seenPayloads.length;
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: `durable-reply-${n}`,
              responseId: `resp_up_dur_${n}`,
              messageId: `msg_dur_${n}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws1 = await openFakeWebSocket({ env });
      ws1.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: true,
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        }],
      });
      await ws1.waitFor(
        () => ws1.sent.some(m => m.type === 'response.completed'),
        () => `ws1 completed; sent=${JSON.stringify(ws1.sent)}`,
      );
      const resp1Id = (ws1.sent.find(m => m.type === 'response.completed') as { response: { id: string } }).response.id;
      await ws1.close();

      expect(files.keys().filter(k => k.startsWith('inbound-packs/'))).toEqual([]);

      const ws2 = await openFakeWebSocket({ env });
      ws2.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: false,
        previous_response_id: resp1Id,
        input: 'Follow up on new connection',
      });
      await ws2.waitFor(
        () => ws2.sent.some(m => m.type === 'response.completed'),
        () => `ws2 completed; sent=${JSON.stringify(ws2.sent)}`,
      );
      await ws2.close();

      await repo.siteSettings.save({ siteName: null, publicOrigin: null, offloadLargeRequestFields: false });
      const ws3 = await openFakeWebSocket({ env });
      ws3.sendClient({
        type: 'response.create',
        model: 'gpt-test',
        store: false,
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        }],
      });
      await ws3.waitFor(
        () => ws3.sent.some(m => m.type === 'response.completed'),
        () => `ws3 completed; sent=${JSON.stringify(ws3.sent)}`,
      );
      await ws3.close();
    });

    const firstContent = (seenPayloads[0]!.payload.input[0] as { content: Array<{ image_url: TextValue }> }).content[0]!;
    expect(isLazyText(firstContent.image_url)).toBe(true);
    expect(JSON.stringify(seenPayloads[1]!.unspilled)).toContain(imageUrl);

    const thirdContent = (seenPayloads[2]!.payload.input[0] as { content: Array<{ image_url: TextValue }> }).content[0]!;
    expect(typeof thirdContent.image_url).toBe('string');
    expect(thirdContent.image_url).toBe(imageUrl);
  });

  it('returns websocket_connection_limit_reached and closes the socket when a follow-up turn references an expired or collected pack', async () => {
    const t0 = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });

    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const files = new TrackingFileStore();
    const env = createTestPipelineEnv({ auth: { apiKey }, fileStore: files });
    await env.repo.apiKeys.save(apiKey);
    await env.repo.siteSettings.save({ siteName: null, publicOrigin: null, offloadLargeRequestFields: true });
    await seedUpstreamModel(env.repo);

    const raw = new Uint8Array(3_150_000);
    raw[0] = 0x89;
    raw[1] = 0x50;
    const imageUrl = `data:image/png;base64,${Buffer.from(raw).toString('base64')}`;

    let generateCalls = 0;
    await withStubResponses({
      onGenerate: async () => {
        generateCalls += 1;
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: 'turn-1-ok',
              responseId: 'resp_up_exp_1',
              messageId: 'msg_exp_1',
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const ws = await openFakeWebSocket({ env });
      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_exp_1',
        model: 'gpt-test',
        store: false,
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        }],
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'response.completed'));
      const resp1Id = (ws.sent.find(m => m.type === 'response.completed') as { response: { id: string } }).response.id;

      const afterGrace = t0 + WEBSOCKET_INBOUND_PACK_STAGE_GRACE_MS + 1_000;
      vi.setSystemTime(afterGrace);
      const claimed = await env.repo.spilledFiles.claimCollectible('gc-expired', afterGrace, t0, 10);
      expect(claimed).toHaveLength(1);
      await files.deleteKeys(claimed);
      await env.repo.spilledFiles.acknowledge('gc-expired');
      expect(files.keys().filter(k => k.startsWith('inbound-packs/'))).toEqual([]);

      ws.sendClient({
        type: 'response.create',
        event_id: 'evt_exp_2',
        model: 'gpt-test',
        store: false,
        previous_response_id: resp1Id,
        input: 'Follow up after pack expired',
      });
      await ws.waitFor(() => ws.sent.some(m => m.type === 'error' && m.event_id === 'evt_exp_2'));
      await ws.waitFor(() => ws.closeCalls.length === 1);

      const errorFrame = ws.sent.find(m => m.type === 'error' && m.event_id === 'evt_exp_2') as {
        status: number;
        error: { type: string; code: string; message: string };
      };
      expect(errorFrame.status).toBe(400);
      expect(errorFrame.error).toMatchObject({
        type: 'invalid_request_error',
        code: 'websocket_connection_limit_reached',
      });
      expect(ws.closeCalls).toEqual([{ code: 1000, reason: undefined }]);
      await ws.close();
    });

    expect(generateCalls).toBe(1);
  });
});
