import type { ExecutionContext } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { createApp } from '../../src/app.ts';
import {
  DATA_PLANE_HTTP_ROUTES,
  type DataPlaneHttpRouteId,
} from '../../src/data-plane/http/routes-table.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../src/repo/models-cache-contract.ts';
import { SqlRepo } from '../../src/repo/sql.ts';
import type { ApiKey, User } from '../../src/repo/types.ts';
import { installDumpStubs } from '../dump/test-fixtures.ts';
import { createSqliteTestDb } from '../repo/test-sqlite.ts';
import {
  buildCustomUpstreamRecord,
  MOCKED_FETCH_EGRESS,
  parseSSEText,
  sseResponse,
  upstreamPluginsMap,
} from '../test-utils/app.ts';
import {
  installWorkerWebSocketRuntime,
  type TestWorkerWebSocket,
} from '../test-utils/worker-websocket.ts';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from '@floway-dev/protocols/openai-responses';
import { jsonResponse, stubUpstreamModel, withMockedFetch } from '@floway-dev/test-utils';
import type { FlagId, UpstreamRecord } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

const createWaitUntilTracker = () => {
  const pending: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const waitUntil = (work: Promise<unknown>): void => {
    const tracked = Promise.resolve(work).catch(err => {
      errors.push(err);
    });
    pending.push(tracked);
  };
  const drain = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  };
  return { waitUntil, drain, errors };
};

const setupRealSqlApp = async (options: {
  readonly dumpRetentionSeconds?: number | null;
} = {}) => {
  const repo = new SqlRepo(await createSqliteTestDb());
  const user: User = {
    id: 1,
    username: 'admin',
    passwordHash: null,
    isAdmin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  };
  await repo.users.save(user);

  const apiKey: ApiKey = {
    id: `key_${crypto.randomUUID()}`,
    userId: user.id,
    name: 'red-team-key',
    key: `raw_${crypto.randomUUID().replace(/-/g, '')}`,
    serverSecret: '00'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: options.dumpRetentionSeconds ?? 3600,
    openaiResponsesRetentionSeconds: 30 * 24 * 60 * 60,
  };
  await repo.apiKeys.save(apiKey);

  const tracker = createWaitUntilTracker();
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  const app = createApp({
    plugins: upstreamPluginsMap,
    resolveRuntime: () => ({
      repo,
      waitUntil: tracker.waitUntil,
    }),
  });

  return { repo, user, apiKey, app, tracker, dumpStubs };
};

const seedCustomUpstream = async (
  repo: SqlRepo,
  options: {
    readonly id: string;
    readonly baseUrl?: string;
    readonly sortOrder?: number;
    readonly endpoints: ModelEndpoints;
    readonly models: ReadonlyArray<{
      readonly id: string;
      readonly endpoints?: ModelEndpoints;
      readonly enabledFlags?: readonly FlagId[];
    }>;
  },
): Promise<UpstreamRecord> => {
  const upstream = buildCustomUpstreamRecord({
    id: options.id,
    name: options.id,
    sortOrder: options.sortOrder ?? 0,
    proxyFallbackList: MOCKED_FETCH_EGRESS,
    config: {
      baseUrl: options.baseUrl ?? 'https://custom.example.com',
      apiKey: 'sk-red-team',
      endpoints: options.endpoints,
      ingressHeadersRules: [],
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  });

  await repo.upstreams.insertAtEnd({
    upstream,
    modelsWrite: {
      models: options.models.map(model => ({
        source: 'manual' as const,
        model: stubUpstreamModel({
          id: model.id,
          upstreamModelId: model.id,
          kind: 'chat',
          endpoints: model.endpoints ?? options.endpoints,
          ...(model.enabledFlags !== undefined ? { enabledFlags: [...model.enabledFlags] } : {}),
        }),
      })),
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });

  return upstream;
};

const anthropicOverloadedSseResponse = (): Response =>
  sseResponse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_overloaded_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus',
          content: [],
          stop_reason: null,
          stop_details: null,
          stop_sequence: null,
          container: null,
          usage: { input_tokens: 12, output_tokens: 0 },
        },
      },
    },
    {
      event: 'error',
      data: {
        type: 'error',
        error: {
          type: 'overloaded_error',
          message: 'upstream overloaded',
        },
      },
    },
  ]);

const queryUpstreamPerformanceErrors = async (repo: SqlRepo, upstreamId: string): Promise<number> => {
  const overview = await repo.performance.queryOverview({
    actorUserId: 1,
    isAdmin: true,
    visibleUserIds: [],
    visibleUpstreams: [],
    start: '2000-01-01T00',
    end: '2099-12-31T23',
    groupBy: 'upstream',
    bucketForHour: () => 'all',
    filters: { keyIds: [], userIds: [], models: [], upstreams: [upstreamId], runtimeLocations: [], operations: [] },
  });
  return overview.axes.upstream.find(entry => entry.group === upstreamId)?.errors ?? 0;
};

const waitForWsMessages = async (
  socket: TestWorkerWebSocket,
  done: (messages: readonly Record<string, unknown>[]) => boolean,
  timeoutMs = 2_000,
): Promise<readonly Record<string, unknown>[]> => {
  const messages: Record<string, unknown>[] = [];
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error(`Timed out waiting for WebSocket frames; received ${JSON.stringify(messages)}`));
    }, timeoutMs);
    const onMessage = (event: Event): void => {
      messages.push(JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>);
      if (!done(messages)) return;
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      resolve(messages);
    };
    socket.addEventListener('message', onMessage);
  });
};

const withTimeout = async <T>(work: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cross-protocol streaming wire errors end-to-end', () => {
  test('translates Anthropic SSE event: error into OpenAI Chat Completions HTTP SSE and records upstream failure', async () => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_anthropic_chat',
      endpoints: { anthropicMessages: {} },
      models: [{ id: 'claude-opus' }],
    });

    const { response, bodyText } = await withMockedFetch(
      async request => {
        expect(new URL(request.url).pathname).toBe('/v1/messages');
        return anthropicOverloadedSseResponse();
      },
      async () => {
        const res = await app.request('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-opus',
            messages: [{ role: 'user', content: 'hello' }],
            stream: true,
          }),
        });
        return { response: res, bodyText: await res.text() };
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const frames = parseSSEText(bodyText);
    const errorPayloads = frames
      .filter(frame => frame.data !== '[DONE]')
      .map(frame => JSON.parse(frame.data) as Record<string, unknown>)
      .filter(payload => 'error' in payload);

    expect(errorPayloads).toHaveLength(1);
    expect(errorPayloads[0]).toMatchObject({
      error: {
        message: 'upstream overloaded',
      },
    });
    expect((errorPayloads[0] as { error: { type?: string } }).error.type).not.toBe('internal_error');
    expect(frames.some(frame => frame.data === '[DONE]')).toBe(false);

    await tracker.drain();
    expect(tracker.errors).toEqual([]);
    expect(await queryUpstreamPerformanceErrors(repo, 'up_anthropic_chat')).toBe(1);

    const dumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.meta.error).toMatchObject({
      kind: 'failed',
      reason: 'overloaded_error: upstream overloaded',
    });
  });

  test('translates Anthropic SSE event: error into Gemini HTTP SSE and records upstream failure', async () => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_anthropic_gemini',
      endpoints: { anthropicMessages: {} },
      models: [{ id: 'claude-opus' }],
    });

    const { response, bodyText } = await withMockedFetch(
      async request => {
        expect(new URL(request.url).pathname).toBe('/v1/messages');
        return anthropicOverloadedSseResponse();
      },
      async () => {
        const res = await app.request('/v1beta/models/claude-opus:streamGenerateContent?alt=sse', {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey.key,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          }),
        });
        return { response: res, bodyText: await res.text() };
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    // Gemini GenerateContent SSE serializes mid-stream errors as raw JSON blocks.
    const wireObjects = bodyText
      .split('\n\n')
      .map(block => block.trim())
      .filter(Boolean)
      .map(block => (block.startsWith('data: ') ? block.slice(6) : block))
      .map(payload => JSON.parse(payload) as Record<string, unknown>);
    const errorPayloads = wireObjects.filter(payload => 'error' in payload);

    expect(errorPayloads).toHaveLength(1);
    expect(errorPayloads[0]).toMatchObject({
      error: {
        code: 503,
        status: 'UNAVAILABLE',
        message: 'upstream overloaded',
      },
    });

    await tracker.drain();
    expect(tracker.errors).toEqual([]);
    expect(await queryUpstreamPerformanceErrors(repo, 'up_anthropic_gemini')).toBe(1);

    const dumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(1);
    expect(dumps[0]!.meta.error).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('upstream overloaded'),
    });
  });

  test('translates OpenAI Responses SSE response.failed with bio_policy into Anthropic refusal stop_reason and message_stop', async () => {
    const { repo, apiKey, app, tracker } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_responses_policy',
      endpoints: { openaiResponses: {} },
      models: [{ id: 'gpt-5' }],
    });

    const { response, bodyText } = await withMockedFetch(
      async request => {
        expect(new URL(request.url).pathname).toBe('/v1/responses');
        return sseResponse([
          {
            event: 'response.created',
            data: {
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: 'resp_bio_policy',
                object: 'response',
                created_at: 1,
                model: 'gpt-5',
                status: 'in_progress',
                output: [],
                incomplete_details: null,
                error: null,
              },
            },
          },
          {
            event: 'response.failed',
            data: {
              type: 'response.failed',
              sequence_number: 1,
              response: {
                id: 'resp_bio_policy',
                object: 'response',
                created_at: 1,
                model: 'gpt-5',
                status: 'failed',
                output: [],
                incomplete_details: null,
                error: {
                  code: 'bio_policy',
                  message: 'Blocked by biological safety policy',
                },
              },
            },
          },
        ]);
      },
      async () => {
        const res = await app.request('/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey.key,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-5',
            max_tokens: 1024,
            messages: [{ role: 'user', content: 'hello' }],
            stream: true,
          }),
        });
        return { response: res, bodyText: await res.text() };
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const frames = parseSSEText(bodyText);
    const events = frames.map(frame => JSON.parse(frame.data) as Record<string, unknown>);

    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.some(event => event.type === 'message_start')).toBe(true);
    const refusalDelta = events.find(
      event => event.type === 'message_delta'
        && (event.delta as { stop_reason?: string } | undefined)?.stop_reason === 'refusal',
    );
    expect(refusalDelta).toBeDefined();
    expect(events.at(-1)?.type).toBe('message_stop');

    await tracker.drain();
    expect(tracker.errors).toEqual([]);
  });

  test('translates Anthropic SSE event: error into OpenAI Responses HTTP SSE (single error + response.failed trailer) and WebSocket (single error, zero missing-terminal 500)', async () => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_anthropic_responses',
      endpoints: { anthropicMessages: {} },
      models: [{ id: 'claude-opus' }],
    });

    await withMockedFetch(
      async request => {
        expect(new URL(request.url).pathname).toBe('/v1/messages');
        return anthropicOverloadedSseResponse();
      },
      async () => {
        // 1) OpenAI Responses HTTP SSE
        const httpResp = await app.request('/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-opus',
            input: 'hello http',
            stream: true,
          }),
        });

        expect(httpResp.status).toBe(200);
        expect(httpResp.headers.get('content-type')).toContain('text/event-stream');
        const sseText = await httpResp.text();
        expect(sseText).not.toContain(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
        const sseFrames = parseSSEText(sseText);
        expect(sseFrames.at(-1)?.data).toBe('[DONE]');

        const sseJsonEvents = sseFrames
          .filter(frame => frame.data !== '[DONE]')
          .map(frame => ({
            event: frame.event,
            data: JSON.parse(frame.data) as Record<string, unknown>,
          }));
        const errorFrames = sseJsonEvents.filter(frame => frame.event === 'error' || frame.data.type === 'error');
        expect(errorFrames).toHaveLength(1);
        expect(errorFrames[0]!.data).toMatchObject({
          type: 'error',
          message: 'upstream overloaded',
        });

        const failedFrames = sseJsonEvents.filter(
          frame => frame.event === 'response.failed' || frame.data.type === 'response.failed',
        );
        expect(failedFrames).toHaveLength(1);
        expect(failedFrames[0]!.data).toMatchObject({
          type: 'response.failed',
          response: {
            status: 'failed',
            error: {
              message: 'upstream overloaded',
            },
          },
        });

        // 2) OpenAI Responses WebSocket
        const wsRuntime = installWorkerWebSocketRuntime();
        try {
          const executionCtx = {
            waitUntil: tracker.waitUntil,
            passThroughOnException: () => {},
            props: {},
          } satisfies ExecutionContext;

          const upgrade = await app.fetch(new Request('https://example.test/v1/responses', {
            method: 'GET',
            headers: {
              upgrade: 'websocket',
              authorization: `Bearer ${apiKey.key}`,
            },
          }), {}, executionCtx);
          expect(upgrade.status).toBe(101);
          const client = wsRuntime.pairs.at(-1)!.client;

          const receivedAll: Record<string, unknown>[] = [];
          client.addEventListener('message', event => {
            receivedAll.push(JSON.parse((event as MessageEvent<string>).data) as Record<string, unknown>);
          });

          const firstError = waitForWsMessages(client, msgs => msgs.some(m => m.type === 'error'));
          client.send(JSON.stringify({
            type: 'response.create',
            model: 'claude-opus',
            input: 'hello ws',
          }));
          await firstError;
          // Allow the turn loop to finish reading EOF before inspecting trailing frames.
          await new Promise(resolve => setTimeout(resolve, 30));

          const wsErrors = receivedAll.filter(msg => msg.type === 'error');
          expect(wsErrors).toHaveLength(1);
          expect(wsErrors[0]).toMatchObject({
            type: 'error',
            message: 'upstream overloaded',
          });
          expect(JSON.stringify(receivedAll)).not.toContain(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
          expect(receivedAll.some(msg => msg.status === 500)).toBe(false);

          client.close();
        } finally {
          wsRuntime.restore();
        }
      },
    );

    await tracker.drain();
    expect(tracker.errors).toEqual([]);
    expect(await queryUpstreamPerformanceErrors(repo, 'up_anthropic_responses')).toBe(2);

    const dumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(2);
    for (const dump of dumps) {
      expect(dump.meta.error).toMatchObject({
        kind: 'failed',
        reason: 'upstream overloaded',
      });
    }
  });
});

describe('hanging keep-alive upstream socket after early [DONE]', () => {
  const createHangingOpenAISseStream = (signal: AbortSignal): ReadableStream<Uint8Array> => {
    const wire = [
      `data: ${JSON.stringify({
        id: 'chatcmpl_keepalive',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'gpt-keepalive',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'keep-alive answer' }, finish_reason: 'stop' }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'chatcmpl_keepalive',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'gpt-keepalive',
        choices: [],
        usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 },
      })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    let emitted = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!emitted) {
          emitted = true;
          controller.enqueue(textEncoder.encode(wire));
          return;
        }
        return new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
      cancel() {
        // Resolves cleanly when host teardown cancels the hanging tail drain.
      },
    });
  };

  test.each([
    { label: 'stream: false (buffered collection)', stream: false },
    { label: 'stream: true (SSE streaming)', stream: true },
  ])('completes promptly, aborts upstream signal, resolves waitUntil, and marks HttpCapture complete for $label', async ({ stream }) => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_keepalive',
      endpoints: { openaiChatCompletions: {} },
      models: [{ id: 'gpt-keepalive' }],
    });

    const upstreamSignals: AbortSignal[] = [];

    await withMockedFetch(
      async request => {
        expect(new URL(request.url).pathname).toBe('/v1/chat/completions');
        upstreamSignals.push(request.signal);
        return new Response(createHangingOpenAISseStream(request.signal), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      async () => {
        const response = await withTimeout(
          Promise.resolve(app.request('/v1/chat/completions', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${apiKey.key}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: 'gpt-keepalive',
              messages: [{ role: 'user', content: 'hi' }],
              stream,
            }),
          })),
          2_000,
          `initial response (${stream ? 'stream' : 'buffered'})`,
        );

        expect(response.status).toBe(200);
        if (stream) {
          const text = await withTimeout(response.text(), 2_000, 'SSE body read');
          const frames = parseSSEText(text);
          expect(frames.at(-1)?.data).toBe('[DONE]');
          const content = frames
            .filter(frame => frame.data !== '[DONE]')
            .map(frame => (JSON.parse(frame.data) as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0]?.delta?.content ?? '')
            .join('');
          expect(content).toBe('keep-alive answer');
        } else {
          const json = await withTimeout(
            response.json() as Promise<{ choices: Array<{ message: { content: string } }> }>,
            2_000,
            'buffered JSON read',
          );
          expect(json.choices[0]?.message.content).toBe('keep-alive answer');
        }
      },
    );

    expect(upstreamSignals).toHaveLength(1);
    expect(upstreamSignals[0]!.aborted).toBe(true);

    await withTimeout(tracker.drain(), 2_000, 'waitUntil drain');
    expect(tracker.errors).toEqual([]);

    const dumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(1);
    const dump = dumps[0]!;
    expect(dump.meta.error).toBeNull();
    expect(dump.capture?.exchanges).toHaveLength(1);
    expect(dump.capture?.exchanges[0]?.response?.complete).toBe(true);
    expect(dump.capture?.exchanges[0]?.response?.error).toBeNull();
    expect(dump.response.upstream?.body.type).toBe('stream');
  });
});

describe('pre-header uncaught internal panic across all 19 data-plane HTTP routes', () => {
  const buildRequestForRoute = (
    routeId: DataPlaneHttpRouteId,
    apiKey: string,
  ): { readonly path: string; readonly init: RequestInit } => {
    const jsonRequest = (path: string, body: unknown, authHeaders: Record<string, string> = { authorization: `Bearer ${apiKey}` }) => ({
      path,
      init: {
        method: 'POST',
        headers: {
          ...authHeaders,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    });

    switch (routeId) {
    case 'openaiChatCompletions':
      return jsonRequest('/v1/chat/completions', { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] });
    case 'openaiResponses':
      return jsonRequest('/v1/responses', { model: 'gpt-test', input: 'hi' });
    case 'openaiResponsesCompact':
      return jsonRequest('/v1/responses/compact', { model: 'gpt-test', input: 'hi' });
    case 'anthropicMessages':
      return jsonRequest(
        '/v1/messages',
        { model: 'claude-test', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      );
    case 'anthropicMessagesCountTokens':
      return jsonRequest(
        '/v1/messages/count_tokens',
        { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] },
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      );
    case 'geminiGenerateContent':
      return jsonRequest(
        '/v1beta/models/gemini-2.5-pro:generateContent',
        { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
        { 'x-goog-api-key': apiKey },
      );
    case 'geminiGenerateContentCountTokens':
      return jsonRequest(
        '/v1beta/models/gemini-2.5-pro:countTokens',
        { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
        { 'x-goog-api-key': apiKey },
      );
    case 'openaiCompletions':
      return jsonRequest('/v1/completions', { model: 'gpt-test', prompt: 'hi' });
    case 'openaiEmbeddings':
      return jsonRequest('/v1/embeddings', { model: 'text-embedding-3-small', input: 'hi' });
    case 'openaiImagesGenerations':
      return jsonRequest('/v1/images/generations', { model: 'gpt-image-1', prompt: 'sunset' });
    case 'openaiImagesEdits':
      return jsonRequest('/v1/images/edits', {
        model: 'gpt-image-1',
        images: [{ image_url: 'https://example.com/input.png' }],
        prompt: 'brighten',
      });
    case 'openaiAudioTranscriptions': {
      const form = new FormData();
      form.append('model', 'whisper-1');
      form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'sample.wav', { type: 'audio/wav' }));
      return {
        path: '/v1/audio/transcriptions',
        init: {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}` },
          body: form,
        },
      };
    }
    case 'cohereV1Rerank':
      return jsonRequest('/v1/rerank', { model: 'rerank-1', query: 'q', documents: ['doc'] });
    case 'cohereV2Rerank':
      return jsonRequest('/v2/rerank', { model: 'rerank-2', query: 'q', documents: ['doc'] });
    case 'jinaV1Rerank':
      return jsonRequest('/jina/v1/rerank', { model: 'jina-reranker', query: 'q', documents: ['doc'] });
    case 'voyageV1Rerank':
      return jsonRequest('/voyage/v1/rerank', { model: 'rerank-2', query: 'q', documents: ['doc'] });
    case 'typesafeSystemOne':
      return jsonRequest('/v1/systemone', {
        model: 'decision-1',
        state: 'hello',
        questions: { ok: { type: 'noul', instructions: 'Is this ok?' } },
      });
    case 'openAiDecisions':
      return jsonRequest('/v1/decisions', {
        model: 'decision-1',
        input: 'hello',
        questions: [{ type: 'predicate', name: 'ok', instructions: 'Is this ok?' }],
      });
    case 'alphaSearch':
      return jsonRequest('/alpha/search', {
        commands: { search_query: [{ q: 'floway' }] },
      });
    }
  };

  test('returns HTTP 500 in the route protocol JSON error envelope for all 19 routes on in-pipeline uncaught panic', async () => {
    expect(DATA_PLANE_HTTP_ROUTES).toHaveLength(19);
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp();

    const panicError = new Error('simulated pre-header repository panic');
    vi.spyOn(repo.upstreamModels, 'resolve').mockRejectedValue(panicError);
    vi.spyOn(repo.webSearchConfig, 'get').mockRejectedValue(panicError);
    const errorLogSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    for (const route of DATA_PLANE_HTTP_ROUTES) {
      const { path, init } = buildRequestForRoute(route.id, apiKey.key);
      const response = await app.request(path, init);

      expect(response.status, `${route.id} status`).toBe(500);
      expect(response.headers.get('content-type'), `${route.id} content-type`).toContain('application/json');
      const body = await response.json() as Record<string, unknown>;

      if (route.id === 'anthropicMessages' || route.id === 'anthropicMessagesCountTokens') {
        expect(body, route.id).toMatchObject({
          type: 'error',
          error: {
            type: 'internal_error',
            message: 'simulated pre-header repository panic',
            provider_specific_fields: { name: 'Error' },
          },
        });
      } else if (route.id === 'geminiGenerateContent' || route.id === 'geminiGenerateContentCountTokens') {
        expect(body, route.id).toMatchObject({
          error: {
            code: 500,
            status: 'INTERNAL',
            message: 'simulated pre-header repository panic',
            details: expect.any(Array),
          },
        });
      } else {
        expect(body, route.id).toMatchObject({
          error: {
            type: 'internal_error',
            message: 'simulated pre-header repository panic',
            provider_specific_fields: { name: 'Error' },
          },
        });
      }
    }

    await tracker.drain();
    expect(tracker.errors).toEqual([]);
    expect(errorLogSpy).toHaveBeenCalledTimes(19);

    const dumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(dumps).toHaveLength(19);
    for (const dump of dumps) {
      expect(dump.meta.status).toBe(500);
      expect(dump.meta.error?.kind).toBe('failed');
    }
  });
});

describe('hosted-tools Round 2 usage preservation and compact upstream anomaly failover', () => {
  test('preserves both Round 1 and Round 2 billable usage in SqlRepo when hosted-tools Round 2 fails mid-stream', async () => {
    const { repo, apiKey, app, tracker } = await setupRealSqlApp();
    await repo.webSearchConfig.save({
      backend: 'tavily',
      tavily: { apiKey: 'tvly-red-team' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });
    await seedCustomUpstream(repo, {
      id: 'up_hosted_tools',
      endpoints: { openaiResponses: {} },
      models: [{
        id: 'gpt-5',
        enabledFlags: ['openai-responses-web-search-shim'],
      }],
    });

    let responsesRound = 0;
    let tavilyCalls = 0;

    const { response, sseText } = await withMockedFetch(
      async request => {
        const url = new URL(request.url);
        if (url.hostname === 'api.tavily.com' && url.pathname === '/search') {
          tavilyCalls += 1;
          return jsonResponse({
            results: [{
              title: 'Floway Docs',
              url: 'https://floway.example.com/docs',
              content: 'Floway gateway architecture overview.',
            }],
          });
        }
        if (url.hostname === 'custom.example.com' && url.pathname === '/v1/responses') {
          responsesRound += 1;
          if (responsesRound === 1) {
            const fnCall = {
              type: 'function_call',
              id: 'fc_search_1',
              call_id: 'call_search_1',
              name: 'web_search',
              arguments: JSON.stringify({ search_query: [{ q: 'floway' }] }),
              status: 'completed',
            };
            const baseResp = {
              id: 'resp_round_1',
              object: 'response',
              created_at: 1,
              model: 'gpt-5',
              status: 'in_progress',
              output: [],
              incomplete_details: null,
              error: null,
            };
            return sseResponse([
              { event: 'response.created', data: { type: 'response.created', sequence_number: 0, response: baseResp } },
              {
                event: 'response.output_item.added',
                data: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fnCall, arguments: '', status: 'in_progress' } },
              },
              {
                event: 'response.output_item.done',
                data: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: fnCall },
              },
              {
                event: 'response.completed',
                data: {
                  type: 'response.completed',
                  sequence_number: 3,
                  response: {
                    ...baseResp,
                    status: 'completed',
                    output: [fnCall],
                    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                  },
                },
              },
              { data: '[DONE]' },
            ]);
          }

          // Round 2 emits usage on response.in_progress, then drops the TCP stream mid-response.
          const round2Wire = [
            `event: response.created\ndata: ${JSON.stringify({
              type: 'response.created',
              sequence_number: 0,
              response: {
                id: 'resp_round_2',
                object: 'response',
                created_at: 2,
                model: 'gpt-5',
                status: 'in_progress',
                output: [],
                incomplete_details: null,
                error: null,
              },
            })}\n\n`,
            `event: response.in_progress\ndata: ${JSON.stringify({
              type: 'response.in_progress',
              sequence_number: 1,
              response: {
                id: 'resp_round_2',
                object: 'response',
                created_at: 2,
                model: 'gpt-5',
                status: 'in_progress',
                output: [],
                incomplete_details: null,
                error: null,
                usage: { input_tokens: 150, output_tokens: 10, total_tokens: 160 },
              },
            })}\n\n`,
          ].join('');

          let sentPrefix = false;
          const failingStream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sentPrefix) {
                sentPrefix = true;
                controller.enqueue(textEncoder.encode(round2Wire));
                return;
              }
              controller.error(new Error('round 2 upstream socket reset'));
            },
          });

          return new Response(failingStream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        throw new Error(`Unexpected upstream fetch ${request.url}`);
      },
      async () => {
        const res = await app.request('/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-5',
            stream: true,
            tools: [{ type: 'web_search' }],
            input: 'search floway',
          }),
        });
        return { response: res, sseText: await res.text() };
      },
    );

    expect(response.status).toBe(200);
    expect(responsesRound).toBe(2);
    expect(tavilyCalls).toBe(1);
    expect(sseText).toContain('round 2 upstream socket reset');

    await tracker.drain();
    expect(tracker.errors).toEqual([]);

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    const metrics = new Map(usageRows[0]!.metrics.map(row => [row.metric, row.quantity]));
    expect(metrics.get('input_tokens')).toBe('250');
    expect(metrics.get('output_tokens')).toBe('30');
  });

  test('fails over compact requests cleanly to candidate 2 on malformed shim SSE stream and on native 502', async () => {
    const { repo, apiKey, app, tracker } = await setupRealSqlApp();
    await seedCustomUpstream(repo, {
      id: 'up_cmp_1',
      baseUrl: 'https://cmp1.example.com',
      sortOrder: 0,
      endpoints: { openaiResponses: {} },
      models: [
        { id: 'gpt-5-shim', enabledFlags: ['openai-responses-compact-shim'] },
        { id: 'gpt-5-native' },
      ],
    });
    await seedCustomUpstream(repo, {
      id: 'up_cmp_2',
      baseUrl: 'https://cmp2.example.com',
      sortOrder: 1,
      endpoints: { openaiResponses: {} },
      models: [
        { id: 'gpt-5-shim', enabledFlags: ['openai-responses-compact-shim'] },
        { id: 'gpt-5-native' },
      ],
    });

    const shimHosts: string[] = [];
    const nativeHosts: string[] = [];

    await withMockedFetch(
      async request => {
        const url = new URL(request.url);
        if (url.pathname === '/v1/responses') {
          shimHosts.push(url.hostname);
          if (url.hostname === 'cmp1.example.com') {
            // Malformed SSE stream triggers failover-able 502 anomaly.
            return new Response('data: {malformed-json\n\n', {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            });
          }
          const summaryMsg = {
            type: 'message',
            id: 'msg_cmp_summary',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Compacted summary from candidate 2', annotations: [] }],
          };
          const baseResp = {
            id: 'resp_cmp_2',
            object: 'response',
            created_at: 1,
            model: 'gpt-5-shim',
            status: 'in_progress',
            output: [],
            incomplete_details: null,
            error: null,
          };
          return sseResponse([
            { event: 'response.created', data: { type: 'response.created', sequence_number: 0, response: baseResp } },
            { event: 'response.output_item.added', data: { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: summaryMsg } },
            { event: 'response.output_item.done', data: { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: summaryMsg } },
            {
              event: 'response.completed',
              data: {
                type: 'response.completed',
                sequence_number: 3,
                response: {
                  ...baseResp,
                  status: 'completed',
                  output: [summaryMsg],
                  usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42 },
                },
              },
            },
            { data: '[DONE]' },
          ]);
        }

        if (url.pathname === '/v1/responses/compact') {
          nativeHosts.push(url.hostname);
          if (url.hostname === 'cmp1.example.com') {
            return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), {
              status: 502,
              headers: { 'content-type': 'application/json' },
            });
          }
          return jsonResponse({
            id: 'resp_native_cmp_2',
            object: 'response.compaction',
            created_at: 1700000000,
            output: [{ type: 'compaction', id: 'cmp_native_2', encrypted_content: 'opaque-native-summary' }],
            usage: { input_tokens: 40, output_tokens: 9, total_tokens: 49 },
          });
        }

        throw new Error(`Unexpected upstream fetch ${request.url}`);
      },
      async () => {
        // 1) Compact shim malformed SSE failover
        const shimResp = await app.request('/v1/responses/compact', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: 'gpt-5-shim', input: 'compact shim history' }),
        });
        expect(shimResp.status).toBe(200);
        const shimBody = await shimResp.json() as { object: string; output: Array<{ type: string }> };
        expect(shimBody.object).toBe('response.compaction');
        expect(shimBody.output.some(item => item.type === 'compaction')).toBe(true);

        // 2) Native compact 502 failover
        const nativeResp = await app.request('/v1/responses/compact', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: 'gpt-5-native', input: 'compact native history' }),
        });
        expect(nativeResp.status).toBe(200);
        const nativeBody = await nativeResp.json() as { object: string; output: Array<{ type: string; encrypted_content?: string }> };
        expect(nativeBody.object).toBe('response.compaction');
        expect(nativeBody.output[0]).toMatchObject({
          type: 'compaction',
          encrypted_content: expect.any(String),
        });
        expect(nativeBody.output[0]!.encrypted_content!.length).toBeGreaterThan(0);
      },
    );

    expect(shimHosts).toContain('cmp1.example.com');
    expect(shimHosts.at(-1)).toBe('cmp2.example.com');
    expect(nativeHosts).toContain('cmp1.example.com');
    expect(nativeHosts.at(-1)).toBe('cmp2.example.com');

    await tracker.drain();
    expect(tracker.errors).toEqual([]);

    const usageRows = await repo.usage.listAll();
    const byModel = new Map(usageRows.map(row => [row.model, row]));
    expect(byModel.get('gpt-5-shim')?.upstream).toBe('up_cmp_2');
    expect(byModel.get('gpt-5-native')?.upstream).toBe('up_cmp_2');
  });

  test('keeps HttpCapture exchange complete: true, error: null on Anthropic message_stop and Responses response.completed over hanging keep-alive sockets', async () => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp({ dumpRetentionSeconds: 3600 });
    await seedCustomUpstream(repo, {
      id: 'up_keepalive_sse',
      baseUrl: 'https://keepalive.example.com',
      endpoints: {
        anthropicMessages: {},
        openaiResponses: {},
      },
      models: [
        { id: 'claude-keepalive', endpoints: { anthropicMessages: {} } },
        { id: 'gpt-keepalive', endpoints: { openaiResponses: {} } },
      ],
    });

    const makeHangingSseResponse = (payload: string, signal: AbortSignal): Response => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(textEncoder.encode(payload));
            return;
          }
          // Simulate a keep-alive upstream socket that never sends EOF and rejects
          // with AbortError when fetch's AbortSignal fires during host teardown.
          return new Promise<void>((_resolve, reject) => {
            if (signal.aborted) {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            signal.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            }, { once: true });
          });
        },
      }, { highWaterMark: 0 });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const anthropicPayload = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ka","type":"message","role":"assistant","model":"claude-keepalive","content":[],"stop_reason":null,"stop_details":null,"stop_sequence":null,"container":null,"usage":{"input_tokens":7,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_details":null,"stop_sequence":null,"container":null},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');

    const baseResp = {
      id: 'resp_ka',
      object: 'response',
      created_at: 1,
      model: 'gpt-keepalive',
      status: 'in_progress',
      output: [],
      incomplete_details: null,
      error: null,
    };
    const msgItem = {
      type: 'message',
      id: 'msg_r_ka',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hello', annotations: [] }],
    };
    const responsesPayload = [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: baseResp })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: msgItem })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: msgItem })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', sequence_number: 3, response: { ...baseResp, status: 'completed', output: [msgItem], usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } } })}\n\n`,
    ].join('');

    await withMockedFetch(
      async request => {
        const url = new URL(request.url);
        if (url.pathname === '/v1/messages') {
          return makeHangingSseResponse(anthropicPayload, request.signal);
        }
        if (url.pathname === '/v1/responses') {
          return makeHangingSseResponse(responsesPayload, request.signal);
        }
        throw new Error(`Unexpected upstream fetch ${request.url}`);
      },
      async () => {
        const anthRes = await app.request('/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey.key,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-keepalive',
            max_tokens: 16,
            stream: true,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        expect(anthRes.status).toBe(200);
        expect(await anthRes.text()).toContain('message_stop');

        const respRes = await app.request('/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-keepalive',
            stream: true,
            input: 'hello',
          }),
        });
        expect(respRes.status).toBe(200);
        expect(await respRes.text()).toContain('response.completed');
      },
    );

    await tracker.drain();
    expect(tracker.errors).toEqual([]);

    const keyDumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(keyDumps).toHaveLength(2);
    for (const record of keyDumps) {
      expect(record.meta.error).toBeNull();
      expect(record.capture?.exchanges).toHaveLength(1);
      expect(record.capture?.exchanges[0]?.response?.complete).toBe(true);
      expect(record.capture?.exchanges[0]?.response?.error).toBeNull();
    }
  });

  test('preserves capture incomplete status and error on mid-stream HTTP client abort and non-streaming 499 abort', async () => {
    const { repo, apiKey, app, tracker, dumpStubs } = await setupRealSqlApp({ dumpRetentionSeconds: 3600 });
    await seedCustomUpstream(repo, {
      id: 'up_client_abort',
      baseUrl: 'https://abort.example.com',
      endpoints: { openaiChatCompletions: {} },
      models: [{ id: 'gpt-abort', endpoints: { openaiChatCompletions: {} } }],
    });

    const partialChunk = `data: ${JSON.stringify({
      id: 'chatcmpl-abort',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-abort',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }],
    })}\n\n`;

    let nonStreamFirstChunkSent!: () => void;
    const nonStreamChunkReady = new Promise<void>(resolve => {
      nonStreamFirstChunkSent = resolve;
    });
    let callIndex = 0;

    await withMockedFetch(
      async request => {
        callIndex += 1;
        const currentCall = callIndex;
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(textEncoder.encode(partialChunk));
              if (currentCall === 2) nonStreamFirstChunkSent();
              return;
            }
            return new Promise<void>((_resolve, reject) => {
              const onAbort = (): void => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              };
              if (request.signal.aborted) {
                onAbort();
                return;
              }
              request.signal.addEventListener('abort', onAbort, { once: true });
            });
          },
        }, { highWaterMark: 0 });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      async () => {
        // 1) Mid-stream SSE client abort via request AbortSignal.
        const streamAbort = new AbortController();
        const streamRes = await app.request('/v1/chat/completions', {
          method: 'POST',
          signal: streamAbort.signal,
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-abort',
            stream: true,
            messages: [{ role: 'user', content: 'abort streaming' }],
          }),
        });
        expect(streamRes.status).toBe(200);
        const reader = streamRes.body!.getReader();
        const firstRead = await reader.read();
        expect(firstRead.done).toBe(false);
        expect(new TextDecoder().decode(firstRead.value)).toContain('partial');
        streamAbort.abort('client aborted mid-stream');
        while (!(await reader.read()).done) {
          // Drain until host closes stream on abort.
        }

        // 2) Non-streaming collection client abort returning HTTP 499.
        const bufferedAbort = new AbortController();
        const bufferedPromise = app.request('/v1/chat/completions', {
          method: 'POST',
          signal: bufferedAbort.signal,
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-abort',
            stream: false,
            messages: [{ role: 'user', content: 'abort buffered' }],
          }),
        });
        await nonStreamChunkReady;
        bufferedAbort.abort('client aborted buffered');
        const bufferedRes = await bufferedPromise;
        expect(bufferedRes.status).toBe(499);
      },
    );

    await tracker.drain();
    expect(tracker.errors).toEqual([]);

    const keyDumps = dumpStubs.stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(keyDumps).toHaveLength(2);
    for (const record of keyDumps) {
      expect(record.capture?.exchanges).toHaveLength(1);
      expect(record.capture?.exchanges[0]?.response?.complete).toBe(false);
      expect(record.capture?.exchanges[0]?.response?.error).not.toBeNull();
    }
  });
});
