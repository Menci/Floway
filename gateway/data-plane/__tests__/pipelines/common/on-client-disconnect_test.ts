import { Hono, type ExecutionContext } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../src/hosts/http.ts';
import {
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  gatewaySpace,
  usageEntryFromTokenUsage,
} from '../../../src/pipelines/common/index.ts';
import { setClientDisconnectDrainTimeoutMsForTesting } from '../../../src/pipelines/common/stages/retain-on-client-disconnect.ts';
import { getCompiledDataPlane } from '../../../src/pipelines/compiled.ts';
import {
  app,
  buildMockUpstreamRecord,
  flushAsyncWork,
  mockModelsResponse,
  setupAppTest,
  warmModelsForTest,
} from '../../test-utils/app.ts';
import { makeSimpleResponseEvents, seedUpstreamModel } from '../chat/openai-responses/fixtures.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUpstreamSnapshot,
  makeTestUser,
  withUpstreamHandlers,
} from './test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  type AuthVars,
} from '@floway-dev/gateway-runtime';
import {
  installWorkerWebSocketRuntime,
  trackBackground,
  type TestWorkerWebSocket,
} from '@floway-dev/gateway-runtime/testing';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineStep,
  defineTerminal,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  getFetch,
  getHttpContentDecoders,
  getWebSocketFetch,
  initEnv,
  initExternalResourceFetcher,
  initFetch,
  initRuntimeKind,
} from '@floway-dev/platform';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type {
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  createDecodeProtocolResponseStage,
  operationOk,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
  type ProtocolOpMap,
  type UpstreamModel,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const encoder = new TextEncoder();

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const waitForCondition = async (
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise<void>(resolve => { setTimeout(resolve, 5); });
  }
};

const sseChunk = (payload: unknown): Uint8Array =>
  encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

const sseEvent = (event: { readonly type: string } & Record<string, unknown>, seq: number): Uint8Array =>
  encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: seq })}\n\n`);

const usageMetricQuantity = (
  rows: ReadonlyArray<{ readonly metrics: ReadonlyArray<{ readonly metric: string; readonly quantity: string }> }>,
  metric: string,
): number =>
  rows.reduce((sum, row) => {
    const found = row.metrics.find(m => m.metric === metric);
    return sum + (found === undefined ? 0 : Number(found.quantity));
  }, 0);

const makeChatDeltaChunk = (content: string) => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1_700_000_000,
  model: 'gpt-test',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

const makeChatFinalChunk = (promptTokens: number, completionTokens: number) => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1_700_000_000,
  model: 'gpt-test',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  },
});

const waitForWsMessages = async (
  socket: TestWorkerWebSocket,
  done: (messages: readonly Record<string, unknown>[]) => boolean,
  timeoutMs = 2_000,
): Promise<readonly Record<string, unknown>[]> => {
  const messages: Record<string, unknown>[] = [];
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error(`Timed out waiting for WS messages; got ${JSON.stringify(messages)}`));
    }, timeoutMs);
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

const connectWsApp = async (apiKey: string, runtime: ReturnType<typeof installWorkerWebSocketRuntime>): Promise<TestWorkerWebSocket> => {
  await warmModelsForTest();
  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  } satisfies ExecutionContext;
  const response = await app.fetch(new Request('https://example.test/v1/responses', {
    method: 'GET',
    headers: { upgrade: 'websocket', 'x-api-key': apiKey },
  }), {}, executionCtx);
  expect(response.status).toBe(101);
  return runtime.pairs.at(-1)!.client;
};

afterEach(() => {
  setClientDisconnectDrainTimeoutMsForTesting(null);
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('onClientDisconnect upstream option', () => {
  it('cancels upstream mid-SSE when set to cancel, and completes & bills full usage + marks dump when set to complete', async () => {
    for (const mode of ['cancel', 'complete'] as const) {
      const { repo, apiKey } = await setupAppTest({
        upstream: buildMockUpstreamRecord({
          id: `up_${mode}`,
          optionOverrides: { onClientDisconnect: mode },
        }),
      });
      await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
      const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

      const firstChunkSent = deferred();
      const releaseTail = deferred();
      let upstreamAbortedBeforeFinish = false;
      let upstreamFinished = false;

      await withMockedFetch(async request => {
        const url = new URL(request.url);
        if (url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-test', endpoints: { openaiChatCompletions: {} } }]));
        }
        if (url.pathname === '/chat/completions') {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              const onAbort = (): void => {
                if (!upstreamFinished) upstreamAbortedBeforeFinish = true;
                try { controller.error(request.signal.reason); } catch { /* already closed */ }
              };
              request.signal.addEventListener('abort', onAbort, { once: true });
              controller.enqueue(sseChunk(makeChatDeltaChunk('hello ')));
              firstChunkSent.resolve();
              await releaseTail.promise;
              if (request.signal.aborted) return;
              controller.enqueue(sseChunk(makeChatDeltaChunk('world')));
              controller.enqueue(sseChunk(makeChatFinalChunk(15, 42)));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              upstreamFinished = true;
              request.signal.removeEventListener('abort', onAbort);
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      }, async () => {
        await warmModelsForTest();
        const clientAbort = new AbortController();
        const response = await app.fetch(new Request('https://example.test/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
          body: JSON.stringify({ model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          signal: clientAbort.signal,
        }));
        expect(response.status).toBe(200);

        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        await firstChunkSent.promise;

        clientAbort.abort(new Error('client disconnected'));
        await reader.cancel('client disconnected').catch(() => {});

        releaseTail.resolve();
        await flushAsyncWork();

        const usage = await repo.usage.listAll();
        if (mode === 'cancel') {
          expect(upstreamAbortedBeforeFinish).toBe(true);
          expect(upstreamFinished).toBe(false);
          expect(usage).toEqual([]);
          expect(dumpStubs.stored).toHaveLength(1);
          expect(dumpStubs.stored[0]!.record.meta.error).toEqual({ kind: 'failed', reason: 'Stream aborted' });
          expect(dumpStubs.stored[0]!.record.meta.clientDisconnected).toBeUndefined();
        } else {
          expect(upstreamAbortedBeforeFinish).toBe(false);
          expect(upstreamFinished).toBe(true);
          expect(usage).toHaveLength(1);
          expect(usageMetricQuantity(usage, 'input_tokens')).toBe(15);
          expect(usageMetricQuantity(usage, 'output_tokens')).toBe(42);
          expect(dumpStubs.stored).toHaveLength(1);
          const meta = dumpStubs.stored[0]!.record.meta;
          expect(meta.status).toBe(200);
          expect(meta.error).toBeNull();
          expect(meta.clientDisconnected).toBe(true);
          expect(meta.inputTokens).toBe(15);
          expect(meta.outputTokens).toBe(42);
        }
      });
    }
  });

  it('completes pre-header HTTP disconnects in background, bills usage, and archives a 499 dump only when complete', async () => {
    for (const mode of ['cancel', 'complete'] as const) {
      const { repo, apiKey } = await setupAppTest({
        upstream: buildMockUpstreamRecord({
          id: `up_prehead_${mode}`,
          optionOverrides: { onClientDisconnect: mode },
        }),
      });
      await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
      const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

      const upstreamDialed = deferred();
      const releaseHeaders = deferred();
      let upstreamAbortedBeforeHeaders = false;

      await withMockedFetch(async request => {
        const url = new URL(request.url);
        if (url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-test', endpoints: { openaiChatCompletions: {} } }]));
        }
        if (url.pathname === '/chat/completions') {
          upstreamDialed.resolve();
          await new Promise<void>(resolve => {
            const onAbort = (): void => {
              upstreamAbortedBeforeHeaders = true;
              resolve();
            };
            request.signal.addEventListener('abort', onAbort, { once: true });
            void releaseHeaders.promise.then(() => {
              request.signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
          if (request.signal.aborted) {
            throw request.signal.reason ?? new DOMException('Aborted', 'AbortError');
          }
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(sseChunk(makeChatDeltaChunk('done')));
              controller.enqueue(sseChunk(makeChatFinalChunk(21, 34)));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      }, async () => {
        await warmModelsForTest();
        const clientAbort = new AbortController();
        const resPromise = app.fetch(new Request('https://example.test/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
          body: JSON.stringify({ model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
          signal: clientAbort.signal,
        }));

        await upstreamDialed.promise;
        clientAbort.abort(new Error('client closed before headers'));
        const res = await resPromise;
        expect(res.status).toBe(499);

        releaseHeaders.resolve();
        await flushAsyncWork();

        const usage = await repo.usage.listAll();
        if (mode === 'cancel') {
          expect(upstreamAbortedBeforeHeaders).toBe(true);
          expect(usage).toEqual([]);
          expect(dumpStubs.stored).toHaveLength(0);
        } else {
          expect(upstreamAbortedBeforeHeaders).toBe(false);
          expect(usage).toHaveLength(1);
          expect(usageMetricQuantity(usage, 'input_tokens')).toBe(21);
          expect(usageMetricQuantity(usage, 'output_tokens')).toBe(34);
          expect(dumpStubs.stored).toHaveLength(1);
          const meta = dumpStubs.stored[0]!.record.meta;
          expect(meta.status).toBe(499);
          expect(meta.error).toBeNull();
          expect(meta.clientDisconnected).toBe(true);
          expect(meta.inputTokens).toBe(21);
          expect(meta.outputTokens).toBe(34);
        }
      });
    }
  });

  it('completes non-streaming chat (collect-stream) and scalar endpoints (/v1/embeddings) after client disconnect', async () => {
    const { repo, apiKey } = await setupAppTest({
      upstream: buildMockUpstreamRecord({
        id: 'up_nonstream',
        optionOverrides: { onClientDisconnect: 'complete' },
      }),
    });
    await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

    const chatStarted = deferred();
    const releaseChat = deferred();
    const embedStarted = deferred();
    const releaseEmbed = deferred();

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([
          { id: 'gpt-test', endpoints: { openaiChatCompletions: {} } },
          { id: 'text-embedding-test', kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
        ]));
      }
      if (url.pathname === '/chat/completions') {
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(sseChunk(makeChatDeltaChunk('part1')));
            chatStarted.resolve();
            await releaseChat.promise;
            controller.enqueue(sseChunk(makeChatFinalChunk(11, 22)));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/embeddings') {
        embedStarted.resolve();
        await releaseEmbed.promise;
        return jsonResponse({
          object: 'list',
          model: 'text-embedding-test',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 88, total_tokens: 88 },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    }, async () => {
      await warmModelsForTest();

      const chatAbort = new AbortController();
      const chatPromise = app.fetch(new Request('https://example.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'gpt-test', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
        signal: chatAbort.signal,
      }));
      await chatStarted.promise;
      chatAbort.abort(new Error('non-streaming chat client gone'));
      expect((await chatPromise).status).toBe(499);
      releaseChat.resolve();

      const embedAbort = new AbortController();
      const embedPromise = app.fetch(new Request('https://example.test/v1/embeddings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'text-embedding-test', input: 'hello' }),
        signal: embedAbort.signal,
      }));
      await embedStarted.promise;
      embedAbort.abort(new Error('embeddings client gone'));
      expect((await embedPromise).status).toBe(499);
      releaseEmbed.resolve();

      await flushAsyncWork();

      const usage = await repo.usage.listAll();
      expect(usageMetricQuantity(usage, 'input_tokens')).toBe(11 + 88);
      expect(usageMetricQuantity(usage, 'output_tokens')).toBe(22);
      expect(dumpStubs.stored).toHaveLength(2);
      expect(dumpStubs.stored.every(entry => entry.record.meta.status === 499 && entry.record.meta.clientDisconnected === true && entry.record.meta.error === null)).toBe(true);
    });
  });

  it('never dials upstream or bills usage when client aborts before send-http executes', async () => {
    const env = createTestPipelineEnv();
    const prepEntered = deferred();
    const releasePrep = deferred();
    let fetchCalls = 0;

    const clientController = new AbortController();
    const services = {
      ...env.services,
      clientSignal: clientController.signal,
      http: {
        fetcher: () => async () => {
          fetchCalls += 1;
          return jsonResponse({ object: 'list', data: [], usage: { prompt_tokens: 10, total_tokens: 10 } });
        },
      },
    };

    const prepStage = defineStep({
      name: 'test:slow-auth-prep',
      services: service<UpstreamServices>(),
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModel>(),
          payload: required<OpenAIEmbeddingsPayload>(),
        },
        provides: {
          'outbound.http.url': required<string>(),
          'outbound.http.method': required<string>(),
          'outbound.http.headers': required<HttpHeaders>(),
          'outbound.http.body': required<HttpRequestBody>(),
        },
      },
      response: { needs: { response: required<ProtocolOperationResult<'openaiEmbeddings'>>() } },
      execute: async (req, scope) => {
        prepEntered.resolve();
        await releasePrep.promise;
        return await scope.next({
          ...req,
          'outbound.http.url': 'https://upstream.example/v1/embeddings',
          'outbound.http.method': 'POST',
          'outbound.http.headers': [['content-type', 'application/json']],
          'outbound.http.body': { kind: 'json', value: { model: 'm', input: 'x' } },
        });
      },
    });

    const upstreamSub = compose({
      name: 'test:pre-dial-abort:upstream',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: { upstream: required, model: required, payload: required },
      response: { response: required, 'outbound.dialStartedAt': optional },
      stages: [
        prepStage,
        createDecodeProtocolResponseStage('openaiEmbeddings'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    });

    const pipeline = compile(compose({
      name: 'test:pre-dial-abort',
      spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRetainOnClientDisconnectStage('openaiEmbeddings'),
        createRecordMeteringStage('openaiEmbeddings', {
          operation: 'embeddings',
          usage: {
            extractFromResult: (_res, ctx) => [usageEntryFromTokenUsage(ctx.identity, { input: 10, output: 0 })],
          },
        }),
        upstreamSub,
      ],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: clientController.signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(pipeline, {
      upstream: makeTestUpstreamSnapshot({ id: 'up_predial' }),
      model: makeTestUpstreamModel({ options: stubUpstreamOptions({ onClientDisconnect: 'complete' }) }),
      payload: { input: 'hello' },
    }, services);

    await prepEntered.promise;
    clientController.abort(new Error('client left before dial'));
    releasePrep.resolve();
    const res = await call;
    expect(res.response.ok).toBe(false);
    host.cancel(call);
    host.close();

    await host.drainBackground();
    await Promise.all(bg);

    expect(fetchCalls).toBe(0);
    expect(await env.repo.usage.listAll()).toEqual([]);
  });

  it('suppresses failover to candidate 2 when candidate 1 fails after client disconnect', async () => {
    const { repo, apiKey } = await setupAppTest({
      upstream: buildMockUpstreamRecord({
        id: 'up_primary',
        name: 'Primary',
        sortOrder: 1,
        config: { baseUrl: 'https://primary.test', apiKey: 'k1', endpoints: { openaiChatCompletions: {} } },
        optionOverrides: { onClientDisconnect: 'complete' },
      }),
    });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_secondary',
      name: 'Secondary',
      sortOrder: 2,
      config: { baseUrl: 'https://secondary.test', apiKey: 'k2', endpoints: { openaiChatCompletions: {} } },
      optionOverrides: { onClientDisconnect: 'complete' },
    }));
    await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

    const primaryDialed = deferred();
    const releasePrimary = deferred();
    let secondaryCalls = 0;

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-failover', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.hostname === 'primary.test' && url.pathname === '/chat/completions') {
        primaryDialed.resolve();
        await releasePrimary.promise;
        return jsonResponse({ error: { message: 'overloaded', type: 'server_error' } }, 503);
      }
      if (url.hostname === 'secondary.test' && url.pathname === '/chat/completions') {
        secondaryCalls += 1;
        return jsonResponse({ error: { message: 'must not run' } }, 500);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    }, async () => {
      await warmModelsForTest();
      const clientAbort = new AbortController();
      const resPromise = app.fetch(new Request('https://example.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'gpt-failover', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: clientAbort.signal,
      }));
      await primaryDialed.promise;
      clientAbort.abort(new Error('client left during primary'));
      expect((await resPromise).status).toBe(499);

      releasePrimary.resolve();
      await flushAsyncWork();

      expect(secondaryCalls).toBe(0);
      expect(dumpStubs.stored).toHaveLength(1);
      expect(dumpStubs.stored[0]!.record.meta.status).toBe(499);
      expect(dumpStubs.stored[0]!.record.meta.clientDisconnected).toBe(true);
      expect(dumpStubs.stored[0]!.record.meta.error).toEqual({ kind: 'upstream' });
    });
  });

  it('suppresses hosted-tool execution and round 2 while finishing and billing round 1 after client disconnect', async () => {
    const env = createTestPipelineEnv({
      auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) },
    });
    const webSearchConfig: WebSearchConfig = {
      backend: 'tavily',
      tavily: { apiKey: 'tvly-test' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    };
    await env.repo.webSearchConfig.save(webSearchConfig);
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-search-disconnect',
        options: stubUpstreamOptions({
          openaiResponsesWebSearch: 'shim',
          onClientDisconnect: 'complete',
        }),
      },
    });

    const round1Started = deferred();
    const releaseRound1Tail = deferred();
    let roundCalls = 0;
    let tavilyCalls = 0;

    const bg: Promise<unknown>[] = [];
    initRuntimeKind('node');
    initEnv(() => undefined);
    initExternalResourceFetcher(env.services.externalResourceFetcher);
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    initGatewayRuntimeBindingsResolver(() => env.bindings);

    const routeApp = new Hono<{ Variables: AuthVars }>();
    routeApp.use('*', async (c, next) => {
      c.set('apiKey', makeTestApiKey({ dumpRetentionSeconds: 3600 }));
      c.set('user', makeTestUser());
      c.set('clientSettings', resolveClientSettings({}));
      await next();
    });
    routeApp.post('/v1/responses', c => servePipelineHttp(c, getCompiledDataPlane().httpRoutes.openaiResponses));

    await withMockedFetch(async request => {
      if (new URL(request.url).hostname === 'api.tavily.com') {
        tavilyCalls += 1;
        return jsonResponse({ results: [] });
      }
      throw new Error(`Unexpected fetch ${request.url}`);
    }, async () => {
      await withUpstreamHandlers({
        custom: {
          openaiResponses: async (_req, scope) => {
            scope.services.attemptRetention?.arm();
            roundCalls += 1;
            const fnItem = {
              id: 'fc_ws_1',
              type: 'function_call' as const,
              status: 'completed' as const,
              call_id: 'call_ws_1',
              name: 'web_search',
              arguments: JSON.stringify({ search_query: [{ q: 'floway' }] }),
            };
            const baseResponse = {
              id: 'resp_ht_1',
              object: 'response' as const,
              created_at: 1_700_000_000,
              model: 'gpt-search-disconnect',
              status: 'in_progress' as const,
              output: [],
              error: null,
              incomplete_details: null,
            };
            const allEvents: OpenAIResponsesStreamEventEx[] = [
              { type: 'response.created', sequence_number: 0, response: baseResponse },
              { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: fnItem },
              { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnItem },
              {
                type: 'response.completed',
                sequence_number: 3,
                response: {
                  ...baseResponse,
                  status: 'completed',
                  output: [fnItem],
                  usage: { input_tokens: 40, output_tokens: 18, total_tokens: 58 },
                },
              },
            ];
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                round1Started.resolve();
                yield ok(allEvents[0]!);
                await releaseRound1Tail.promise;
                for (const event of allEvents.slice(1)) {
                  yield ok(event);
                }
              })(),
            );
            return {
              response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
            };
          },
        },
      }, async () => {
        const clientAbort = new AbortController();
        const response = await routeApp.fetch(new Request('https://example.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-search-disconnect',
            stream: true,
            tools: [{ type: 'web_search' }],
            input: 'Search Floway',
          }),
          signal: clientAbort.signal,
        }));
        if (response.status !== 200) {
          throw new Error(`Expected 200, got ${response.status}: ${await response.text()}`);
        }
        const reader = response.body!.getReader();
        await reader.read();
        await round1Started.promise;

        clientAbort.abort(new Error('client closed during hosted tool turn 1'));
        await reader.cancel().catch(() => {});

        releaseRound1Tail.resolve();
        await Promise.allSettled(bg);

        expect(roundCalls).toBe(1);
        expect(tavilyCalls).toBe(0);
        const usage = await env.repo.usage.listAll();
        expect(usage).toHaveLength(1);
        expect(usageMetricQuantity(usage, 'input_tokens')).toBe(40);
        expect(usageMetricQuantity(usage, 'output_tokens')).toBe(18);
      });
    });
  });

  it('aborts a stalled background drain when the fixed drain cap expires', async () => {
    setClientDisconnectDrainTimeoutMsForTesting(50);

    const { repo, apiKey } = await setupAppTest({
      upstream: buildMockUpstreamRecord({
        id: 'up_timeout',
        optionOverrides: { onClientDisconnect: 'complete' },
      }),
    });
    await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

    const firstChunkSent = deferred();
    const upstreamAborted = deferred();

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-stall', endpoints: { openaiChatCompletions: {} } }]));
      }
      if (url.pathname === '/chat/completions') {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sseChunk(makeChatDeltaChunk('stalling...')));
            firstChunkSent.resolve();
            request.signal.addEventListener('abort', () => {
              upstreamAborted.resolve();
              try { controller.error(request.signal.reason); } catch { /* already closed */ }
            }, { once: true });
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    }, async () => {
      await warmModelsForTest();
      const clientAbort = new AbortController();
      const response = await app.fetch(new Request('https://example.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'gpt-stall', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: clientAbort.signal,
      }));
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await reader.read();
      await firstChunkSent.promise;

      clientAbort.abort(new Error('client gone'));
      await reader.cancel().catch(() => {});

      await upstreamAborted.promise;
      await flushAsyncWork();

      expect(dumpStubs.stored).toHaveLength(1);
      const meta = dumpStubs.stored[0]!.record.meta;
      expect(meta.clientDisconnected).toBe(true);
      expect(meta.error).toEqual({ kind: 'failed', reason: expect.any(String) });
    });
  });

  it('drains Responses WebSocket turns on client close and on hard response.interrupt without blocking Turn 2', async () => {
    const { repo, apiKey } = await setupAppTest({
      upstream: buildMockUpstreamRecord({
        id: 'up_ws_complete',
        optionOverrides: { onClientDisconnect: 'complete' },
      }),
    });
    await repo.apiKeys.update(apiKey.id, { dumpRetentionSeconds: 3600 });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

    const turn1Created = deferred();
    const releaseTurn1 = deferred();
    const turn3Created = deferred();
    const releaseTurn3 = deferred();
    let callIndex = 0;

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-ws-complete', endpoints: { openaiResponses: {} } }]));
      }
      if (url.pathname === '/responses') {
        callIndex += 1;
        const currentCall = callIndex;
        if (currentCall === 1) {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              const kept = {
                id: 'msg_1',
                type: 'message',
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'partial ', annotations: [] }],
              };
              controller.enqueue(sseEvent({
                type: 'response.created',
                response: { id: 'resp_up_1', object: 'response', model: 'gpt-ws-complete', status: 'in_progress', output: [], error: null, incomplete_details: null },
              }, 0));
              controller.enqueue(sseEvent({ type: 'response.output_item.added', output_index: 0, item: kept }, 1));
              controller.enqueue(sseEvent({ type: 'response.output_item.done', output_index: 0, item: kept }, 2));
              controller.enqueue(sseEvent({ type: 'response.output_item.added', output_index: 1, item: { id: 'rs_p', type: 'reasoning', summary: [] } }, 3));
              turn1Created.resolve();
              await releaseTurn1.promise;
              expect(request.signal.aborted).toBe(false);
              controller.enqueue(sseEvent({
                type: 'response.completed',
                response: {
                  id: 'resp_up_1',
                  object: 'response',
                  model: 'gpt-ws-complete',
                  status: 'completed',
                  output: [kept],
                  usage: { input_tokens: 100, output_tokens: 250, total_tokens: 350 },
                },
              }, 4));
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        if (currentCall === 2) {
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              const events = makeSimpleResponseEvents({
                responseId: 'resp_up_2',
                model: 'gpt-ws-complete',
                text: 'turn 2 fast reply',
                usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42 },
              });
              events.forEach((event, idx) => {
                controller.enqueue(sseEvent(event as { type: string } & Record<string, unknown>, idx));
              });
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(sseEvent({
              type: 'response.created',
              response: { id: 'resp_up_3', object: 'response', model: 'gpt-ws-complete', status: 'in_progress', output: [], error: null, incomplete_details: null },
            }, 0));
            turn3Created.resolve();
            await releaseTurn3.promise;
            expect(request.signal.aborted).toBe(false);
            controller.enqueue(sseEvent({
              type: 'response.completed',
              response: {
                id: 'resp_up_3',
                object: 'response',
                model: 'gpt-ws-complete',
                status: 'completed',
                output: [],
                usage: { input_tokens: 55, output_tokens: 77, total_tokens: 132 },
              },
            }, 1));
            controller.close();
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    }, async () => {
      const runtime = installWorkerWebSocketRuntime();
      try {
        const client = await connectWsApp(apiKey.key, runtime);

        const t1Initial = waitForWsMessages(client, msgs => msgs.length === 4);
        client.send(JSON.stringify({
          type: 'response.create',
          model: 'gpt-ws-complete',
          input: 'turn 1',
          store: false,
        }));
        const t1Start = await t1Initial;
        await turn1Created.promise;
        const turn1Id = (t1Start[0]!.response as { id: string }).id;

        const t1Interrupted = waitForWsMessages(client, msgs => msgs.some(m => m.type === 'response.incomplete'));
        client.send(JSON.stringify({
          type: 'response.interrupt',
          response_id: turn1Id,
          mode: 'discard_partial_items',
        }));
        const interruptMsgs = await t1Interrupted;
        expect(interruptMsgs.map(m => m.type)).toEqual([
          'response.interrupt.accepted',
          'response.output_item.interrupted',
          'response.incomplete',
        ]);

        const t2Done = waitForWsMessages(client, msgs => msgs.some(m => m.type === 'response.completed'));
        client.send(JSON.stringify({
          type: 'response.create',
          model: 'gpt-ws-complete',
          previous_response_id: turn1Id,
          input: 'turn 2',
          store: false,
        }));
        await t2Done;
        await waitForCondition(() => dumpStubs.stored.length === 1, 'turn 2 dump before turn 1 finishes');
        expect(dumpStubs.stored[0]!.record.meta.inputTokens).toBe(30);
        expect(dumpStubs.stored[0]!.record.meta.clientDisconnected).toBeUndefined();

        releaseTurn1.resolve();
        await waitForCondition(() => dumpStubs.stored.length === 2, 'turn 1 background dump');
        const turn1Meta = dumpStubs.stored[1]!.record.meta;
        expect(turn1Meta.status).toBe(200);
        expect(turn1Meta.error).toBeNull();
        expect(turn1Meta.clientDisconnected).toBe(true);
        expect(turn1Meta.inputTokens).toBe(100);
        expect(turn1Meta.outputTokens).toBe(250);

        const t3Start = waitForWsMessages(client, msgs => msgs.some(m => m.type === 'response.created'));
        client.send(JSON.stringify({
          type: 'response.create',
          model: 'gpt-ws-complete',
          input: 'turn 3',
          store: false,
        }));
        await t3Start;
        await turn3Created.promise;
        client.close();

        releaseTurn3.resolve();
        await flushAsyncWork();

        expect(dumpStubs.stored).toHaveLength(3);
        const turn3Meta = dumpStubs.stored[2]!.record.meta;
        expect(turn3Meta.status).toBe(499);
        expect(turn3Meta.error).toBeNull();
        expect(turn3Meta.clientDisconnected).toBe(true);
        expect(turn3Meta.inputTokens).toBe(55);
        expect(turn3Meta.outputTokens).toBe(77);

        const usage = await repo.usage.listAll();
        expect(usageMetricQuantity(usage, 'input_tokens')).toBe(100 + 30 + 55);
        expect(usageMetricQuantity(usage, 'output_tokens')).toBe(250 + 12 + 77);
      } finally {
        runtime.restore();
      }
    });
  });

  it('detaches the active outbound WebSocket slot synchronously on inbound WS close before closeAll runs and closes it once drain finishes', async () => {
    const { apiKey } = await setupAppTest({
      upstream: buildMockUpstreamRecord({
        id: 'up_ws_detach',
        optionOverrides: { onClientDisconnect: 'complete' },
      }),
    });

    const releaseTail = deferred();
    const firstYielded = deferred();
    let outboundWsOpenOnRelease = false;
    let outboundWsCloseCount = 0;

    const previousFetch = getFetch();
    const previousDecoders = getHttpContentDecoders();
    const previousWsFetch = getWebSocketFetch();
    const wsRuntime = installWorkerWebSocketRuntime();
    initFetch(previousFetch, {
      decoders: previousDecoders,
      webSocketFetch: async () => {
        const WebSocketPairCtor = (globalThis as unknown as {
          WebSocketPair: new () => { 0: TestWorkerWebSocket; 1: TestWorkerWebSocket };
        }).WebSocketPair;
        const pair = new WebSocketPairCtor();
        pair[1].accept();
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      },
    });
    try {
      await withMockedFetch(async request => {
        const url = new URL(request.url);
        if (url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-ws-detach', endpoints: { openaiResponses: {} } }]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      }, async () => {
        await withUpstreamHandlers({
          custom: {
            openaiResponses: async (req, scope) => {
              const handle = await scope.services.ws!.acquire({
                upstream: req.upstream,
                op: 'openaiResponses',
                connectionKey: 'conn_detach',
                url: 'wss://upstream.example/v1/responses',
                headers: [],
                signal: scope.signal,
              });
              scope.services.attemptRetention?.arm();
              void handle.connection.closed.then(() => { outboundWsCloseCount += 1; });
              const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
                scope,
                () => (async function* () {
                  firstYielded.resolve();
                  yield ok({
                    type: 'response.created',
                    response: { id: 'resp_ws_detach', object: 'response', model: req.model.id, status: 'in_progress', output: [], error: null, incomplete_details: null },
                  } as OpenAIResponsesStreamEventEx);
                  await releaseTail.promise;
                  outboundWsOpenOnRelease = handle.connection.isOpen;
                  yield ok({
                    type: 'response.completed',
                    response: {
                      id: 'resp_ws_detach',
                      object: 'response',
                      model: req.model.id,
                      status: 'completed',
                      output: [],
                      error: null,
                      incomplete_details: null,
                      usage: { input_tokens: 64, output_tokens: 128, total_tokens: 192 },
                    },
                  } as OpenAIResponsesStreamEventEx);
                })(),
              );
              return { response: operationOk({ status: 200, headers: [] }, stream) };
            },
          },
        }, async () => {
          const client = await connectWsApp(apiKey.key, wsRuntime);
          const createdPromise = waitForWsMessages(client, msgs => msgs.some(m => m.type === 'response.created'));

          client.send(JSON.stringify({ type: 'response.create', model: 'gpt-ws-detach', input: 'hi', store: false }));
          await firstYielded.promise;
          await createdPromise;

          client.close();
          await new Promise<void>(resolve => { setTimeout(resolve, 20); });
          expect(outboundWsCloseCount).toBe(0);

          releaseTail.resolve();
          await flushAsyncWork();

          expect(outboundWsOpenOnRelease).toBe(true);
          expect(outboundWsCloseCount).toBe(1);
        });
      });
    } finally {
      initFetch(previousFetch, { decoders: previousDecoders, webSocketFetch: previousWsFetch });
      wsRuntime.restore();
    }
  });

  it('drains and bills an unopened 200 OK stream via onDisposeUnopened when client disconnects before first pull', async () => {
    const env = createTestPipelineEnv();
    const clientController = new AbortController();
    const releaseTail = deferred();
    let drainedEvents = 0;

    const services = {
      ...env.services,
      clientSignal: clientController.signal,
    };

    const upstreamTerminal = defineTerminal({
      name: 'test:unopened-stream-upstream',
      services: service<UpstreamServices>(),
      request: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap['openaiResponses']['request']['payload']>(),
      },
      response: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
        'outbound.dialStartedAt': optional<number>(),
      },
      execute: async (req, scope) => {
        scope.services.attemptRetention?.arm();
        const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
          scope,
          () => (async function* () {
            drainedEvents += 1;
            yield ok({
              type: 'response.created',
              response: { id: 'resp_unopened', object: 'response', model: req.model.id, status: 'in_progress', output: [], error: null, incomplete_details: null },
            } as OpenAIResponsesStreamEventEx);
            await releaseTail.promise;
            drainedEvents += 1;
            yield ok({
              type: 'response.completed',
              response: {
                id: 'resp_unopened',
                object: 'response',
                model: req.model.id,
                status: 'completed',
                output: [],
                error: null,
                incomplete_details: null,
                usage: { input_tokens: 12, output_tokens: 34, total_tokens: 46 },
              },
            } as OpenAIResponsesStreamEventEx);
          })(),
        );
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
          'outbound.dialStartedAt': performance.now(),
        };
      },
    });

    const pipeline = compile(compose({
      name: 'test:unopened-stream-retain',
      spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
      request: { upstream: required, model: required, payload: required, action: required },
      response: { response: required },
      stages: [
        createRetainOnClientDisconnectStage('openaiResponses'),
        createRecordMeteringStage('openaiResponses', {
          operation: 'chat',
          usage: {
            createStreamAccumulator: ctx => {
              let lastUsage: { input: number; output: number } | null = null;
              return {
                observe: event => {
                  if (event.type === 'response.completed' && event.response.usage !== undefined && event.response.usage !== null) {
                    lastUsage = {
                      input: Number(event.response.usage.input_tokens),
                      output: Number(event.response.usage.output_tokens),
                    };
                  }
                },
                finish: ({ completedNormally }) =>
                  completedNormally && lastUsage !== null
                    ? [usageEntryFromTokenUsage(ctx.identity, lastUsage)]
                    : [],
              };
            },
          },
        }),
        upstreamTerminal,
      ],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: clientController.signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(pipeline, {
      upstream: makeTestUpstreamSnapshot({ id: 'up_unopened' }),
      model: makeTestUpstreamModel({ options: stubUpstreamOptions({ onClientDisconnect: 'complete' }) }),
      payload: { input: [{ type: 'message', role: 'user', content: 'hi' }], stream: true } as ProtocolOpMap['openaiResponses']['request']['payload'],
      action: 'generate',
    }, services);

    const res = await call;
    expect(res.response.ok).toBe(true);

    clientController.abort(new Error('client left before first pull'));
    host.cancel(call);
    host.close();

    releaseTail.resolve();
    await host.drainBackground();
    await Promise.all(bg);

    expect(drainedEvents).toBe(2);
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageMetricQuantity(usageRows, 'input_tokens')).toBe(12);
    expect(usageMetricQuantity(usageRows, 'output_tokens')).toBe(34);
  });

  it('aborts upstream immediately without retaining when cancelled by non-client host teardown', async () => {
    const env = createTestPipelineEnv();
    const clientController = new AbortController();
    const entered = deferred();
    const releaseLeaf = deferred();
    let leafAborted = false;

    const services = {
      ...env.services,
      clientSignal: clientController.signal,
    };

    const upstreamTerminal = defineTerminal({
      name: 'test:non-client-cancel-upstream',
      services: service<UpstreamServices>(),
      request: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<OpenAIEmbeddingsPayload>(),
      },
      response: {
        response: required<ProtocolOperationResult<'openaiEmbeddings'>>(),
      },
      execute: async (_req, scope) => {
        scope.services.attemptRetention?.arm();
        entered.resolve();
        await new Promise<void>(resolve => {
          if (scope.signal.aborted) {
            leafAborted = true;
            resolve();
            return;
          }
          const onAbort = (): void => {
            leafAborted = true;
            resolve();
          };
          scope.signal.addEventListener('abort', onAbort, { once: true });
          void releaseLeaf.promise.then(() => {
            scope.signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return {
          response: operationOk(
            { status: 200, headers: [] },
            { object: 'list', data: [], model: 'm', usage: { prompt_tokens: 5, total_tokens: 5 } },
          ),
        };
      },
    });

    const pipeline = compile(compose({
      name: 'test:non-client-cancel',
      spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRetainOnClientDisconnectStage('openaiEmbeddings'),
        upstreamTerminal,
      ],
    }));

    const host = createHostScope({ signal: clientController.signal, waitUntil: () => {} });
    const call = host.run(pipeline, {
      upstream: makeTestUpstreamSnapshot({ id: 'up_panic' }),
      model: makeTestUpstreamModel({ options: stubUpstreamOptions({ onClientDisconnect: 'complete' }) }),
      payload: { input: 'hi' },
    }, services);

    await entered.promise;
    host.cancel(call);
    expect(leafAborted).toBe(true);
    host.close();
    releaseLeaf.resolve();
    await host.drainBackground();
  });
});
