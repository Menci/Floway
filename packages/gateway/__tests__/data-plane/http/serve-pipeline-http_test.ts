import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';

import { createApp } from '../../../src/app.ts';
import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type HttpPipelineEntry,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../src/data-plane/pipelines/common/facts.ts';
import { encodeUtf8 } from '../../../src/data-plane/pipelines/common/lib/body-reader.ts';
import { createDataPlanePipelines } from '../../../src/data-plane/pipelines/http.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import type { AuthVars } from '../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../src/repo/types.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { upstreamPluginsMap } from '../../test-utils/app.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import { stubUpstreamModel } from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const makeApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_http_host',
  userId: 1,
  name: 'http-host-key',
  key: 'raw_http_host_key',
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

const makeEntry = (
  name: string,
  execute: (
    facts: {
      readonly 'http.url': string;
      readonly 'http.method': string;
      readonly 'http.headers': HttpHeaders;
      readonly 'http.body': Uint8Array | null;
      readonly 'serve.startedAt': number;
    },
    scope: Parameters<Parameters<typeof gatewayBaseFacts.defineStage>[0]['execute']>[1],
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly selectedCandidate?: SelectedCandidate;
    readonly usage?: Deferred<readonly UsageEntry[]>;
  }>,
): HttpPipelineEntry => {
  const stage = gatewayBaseFacts.defineStage({
    name,
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
    },
    execute: execute as never,
  });

  return asEntry(gatewayBaseFacts.compose(`test:${name}`, {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: stage,
  }));
};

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

const makeHostApp = (
  apiKey: ApiKey,
  handler: (c: Parameters<typeof servePipelineHttp>[0]) => Promise<Response>,
) => {
  const app = new Hono<{ Variables: AuthVars }>();
  const user = makeUser();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/chat/completions', handler);
  return app;
};

describe('createDataPlanePipelines', () => {
  test('validates and exposes all seven checked gateway entries with all seven upstream plugins', () => {
    const pipelines = createDataPlanePipelines(upstreamPluginsMap);
    expect(pipelines.httpEntry).toBeDefined();
    expect(pipelines.openaiResponsesWebSocketEntry).toBeDefined();
    expect(pipelines.subRequests.imageGenerations).toBeDefined();
    expect(pipelines.subRequests.imageEdits).toBeDefined();
    expect(pipelines.subRequests.alphaSearch).toBeDefined();
    expect(pipelines.subRequests.localWebSearchQuery).toBeDefined();
    expect(pipelines.subRequests.localWebSearchFetchPage).toBeDefined();
  });
});

describe('servePipelineHttp', () => {
  test('aborts and discards the call on buffered/scalar responses and enforces allowsBody(204)', async () => {
    const repo = new InMemoryRepo();
    const { waitUntil, drain, errors } = createWaitUntilTracker();
    let observedSignal: AbortSignal | undefined;

    const entry = makeEntry('buffered-response', async (_facts, scope) => {
      observedSignal = scope.signal;
      return {
        http: {
          status: 200,
          headers: [['content-type', 'application/json']],
          body: encodeUtf8('{"ok":true}'),
          startedAt: 1,
        },
      };
    });

    const app = makeHostApp(makeApiKey(), c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiChatCompletions.panicResponse,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
    }));

    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"hello":"world"}',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(observedSignal?.aborted).toBe(true);
    await drain();
    expect(errors).toEqual([]);

    // Status 204 suppresses a live stream body and aborts/discards the run cleanly.
    let noContentSignal: AbortSignal | undefined;
    let streamDrained = false;
    const noContentEntry = makeEntry('no-content-stream', async (_facts, scope) => {
      noContentSignal = scope.signal;
      const stream = scope.createStream<Uint8Array, HttpStreamError>(async function* () {
        try {
          yield { ok: true, value: encodeUtf8('should-be-dropped') };
        } finally {
          streamDrained = true;
        }
      });
      return {
        http: {
          status: 204,
          headers: [],
          body: stream,
          startedAt: 1,
        },
      };
    });

    const noContentApp = makeHostApp(makeApiKey(), c => servePipelineHttp(c, {
      entry: noContentEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiChatCompletions.panicResponse,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
    }));

    const noContentResp = await noContentApp.request('/v1/chat/completions', { method: 'POST' });
    expect(noContentResp.status).toBe(204);
    expect(noContentResp.body).toBeNull();
    expect(noContentSignal?.aborted).toBe(true);
    await drain();
    expect(streamDrained).toBe(true);
    expect(errors).toEqual([]);
  });

  test('wraps headersToWeb throws inside pre-header panic teardown, logs error, records dump, and returns 500', async () => {
    const repo = new InMemoryRepo();
    const { waitUntil, drain, errors } = createWaitUntilTracker();
    const { stored } = installDumpStubs(initDumpStore, initDumpBroker);
    const loggedPanics: unknown[] = [];
    let observedSignal: AbortSignal | undefined;

    const badHeaderEntry = makeEntry('invalid-header-name', async (_facts, scope) => {
      observedSignal = scope.signal;
      return {
        http: {
          status: 200,
          headers: [['invalid header name', 'value']],
          body: encodeUtf8('ok'),
          startedAt: 1,
        },
      };
    });

    const apiKey = makeApiKey({ dumpRetentionSeconds: 3600 });
    const app = makeHostApp(apiKey, c => servePipelineHttp(c, {
      entry: badHeaderEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.anthropicMessages.panicResponse,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
      onPanic: error => { loggedPanics.push(error); },
    }));

    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      type: 'error',
      error: {
        type: 'internal_error',
      },
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(loggedPanics).toHaveLength(1);
    await drain();
    expect(errors).toEqual([]);
    const keyRecords = stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(keyRecords).toHaveLength(1);
    expect(keyRecords[0]!.meta.status).toBe(500);
    expect(keyRecords[0]!.meta.error?.kind).toBe('failed');
  });

  test('streams chunks through one ReadableStream, taps dump bytes, aborts on done, and ignores post-finalization cancel', async () => {
    const repo = new InMemoryRepo();
    const { waitUntil, drain, errors } = createWaitUntilTracker();
    const { stored } = installDumpStubs(initDumpStore, initDumpBroker);
    let observedSignal: AbortSignal | undefined;

    const streamingEntry = makeEntry('streaming-response', async (_facts, scope) => {
      observedSignal = scope.signal;
      const stream = scope.createStream<Uint8Array, HttpStreamError>(async function* () {
        yield { ok: true, value: encodeUtf8('chunk-1\n') };
        yield { ok: true, value: encodeUtf8('chunk-2\n') };
      });
      return {
        http: {
          status: 200,
          headers: [['content-type', 'text/plain']],
          body: stream,
          startedAt: 1,
        },
      };
    });

    const apiKey = makeApiKey({ dumpRetentionSeconds: 3600 });
    const app = makeHostApp(apiKey, c => servePipelineHttp(c, {
      entry: streamingEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiChatCompletions.panicResponse,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
    }));

    const response = await app.request('/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(decoder.decode(next.value));
    }
    expect(chunks.join('')).toBe('chunk-1\nchunk-2\n');
    expect(observedSignal?.aborted).toBe(true);

    // Post-finalization cancel must remain a no-op and never touch closed host state.
    await expect(reader.cancel('late-cancel')).resolves.toBeUndefined();
    await drain();
    expect(errors).toEqual([]);

    const keyRecords = stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(keyRecords).toHaveLength(1);
    expect(keyRecords[0]!.meta.status).toBe(200);
    expect(keyRecords[0]!.meta.responseBytes).toBe(16);
  });

  test('createApp executes end-to-end data-plane HTTP request with explicit plugins and runtime isolation', async () => {
    const repo = new InMemoryRepo();
    const apiKey = makeApiKey();
    const user = makeUser();
    await repo.users.save(user);
    await repo.apiKeys.save(apiKey);

    const emptyDefaultFlags = Object.fromEntries(
      OPTIONAL_FLAG_IDS.map(id => [id, false]),
    ) as FlagDefaults;

    const upstreamRecord: UpstreamRecord = {
      id: 'up_test',
      kind: 'custom',
      name: 'Test Custom',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      config: {},
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 180,
    };
    await repo.upstreams.insertAtEnd({
      upstream: upstreamRecord,
      modelsWrite: {
        models: [{
          source: 'auto',
          model: stubUpstreamModel({
            id: 'gpt-test',
            upstreamModelId: 'gpt-test',
            kind: 'chat',
            endpoints: { openaiChatCompletions: {} },
          }),
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const space = upstreamOperationFacts<'openaiChatCompletions'>();
    const fakeProviderStage = space.defineStage({
      name: 'fake:chat-completions',
      request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usageModelKey: optional<string>(),
        },
      },
      execute: async (facts, scope) => {
        // Verify gateway auth headers were stripped once by httpEntry prefix.
        expect(facts['http.headers'].some(([k]) => k.toLowerCase() === 'authorization')).toBe(false);
        expect(facts['http.headers'].some(([k]) => k.toLowerCase() === 'x-api-key')).toBe(false);
        const stream = scope.createStream<
          Extract<UpstreamOutcome<'openaiChatCompletions'>, { kind: 'stream' }> extends { stream: import('@floway-dev/pipeline').ManagedStream<infer T, infer _E> } ? T : never,
          import('@floway-dev/protocols/common').ProtocolStreamError<HttpStreamError>
        >(async function* () {
          yield {
            ok: true,
            value: {
              id: 'chatcmpl_1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'gpt-test',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from v10' }, finish_reason: 'stop' }],
            },
          };
          yield {
            ok: true,
            value: {
              id: 'chatcmpl_1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'gpt-test',
              choices: [],
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
            },
          };
        });
        return {
          http: { status: 200, headers: [['x-upstream-trace', 'trace-1']], body: null, startedAt: performance.now() },
          outcome: { kind: 'stream', stream },
        };
      },
    });

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', {
        kind: 'custom',
        defaultFlags: emptyDefaultFlags,
        pipelines: {
          openaiChatCompletions: space.compose('fake:custom:chat', {
            entry: upstreamEntrySlots<'openaiChatCompletions'>(),
            exit: upstreamExitSlots<'openaiChatCompletions'>(),
            stages: [],
            ending: fakeProviderStage,
          }),
        },
        getModels: async () => [],
      }],
    ]);

    const { waitUntil, drain, errors } = createWaitUntilTracker();
    const resolveRuntime = vi.fn(() => ({ repo, waitUntil }));
    const app = createApp({ plugins, resolveRuntime });

    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-test',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-trace')).toBe('trace-1');
    const json = await response.json() as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0]?.message.content).toBe('hello from v10');

    await drain();
    expect(errors).toEqual([]);
    const usage = await repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(usage[0]!.model).toBe('gpt-test');
  });

  test('cancelling a streaming response with a null-prototype or throwing reason still runs finalizeStream and closes host', async () => {
    const repo = new InMemoryRepo();
    const { waitUntil, drain, errors } = createWaitUntilTracker();
    const { stored } = installDumpStubs(initDumpStore, initDumpBroker);
    let observedSignal: AbortSignal | undefined;

    const hangingEntry = makeEntry('hanging-null-cancel', async (_facts, scope) => {
      observedSignal = scope.signal;
      const stream = scope.createStream<Uint8Array, HttpStreamError>(async function* (producer) {
        yield { ok: true, value: encodeUtf8('first-chunk\n') };
        if (!producer.signal.aborted) {
          await new Promise<void>(resolve => {
            producer.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      });
      return {
        http: {
          status: 200,
          headers: [['content-type', 'text/plain']],
          body: stream,
          startedAt: 1,
        },
      };
    });

    const apiKey = makeApiKey({ dumpRetentionSeconds: 3600 });
    const app = makeHostApp(apiKey, c => servePipelineHttp(c, {
      entry: hangingEntry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiChatCompletions.panicResponse,
      plugins: new Map(),
      repo,
      waitUntil,
      runtimeLocation: 'TEST',
    }));

    const response = await app.request('/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    const nullProtoReason = Object.create(null) as Record<string, unknown>;
    nullProtoReason.reason = 'disconnect';
    await expect(reader.cancel(nullProtoReason)).resolves.toBeUndefined();

    expect(observedSignal?.aborted).toBe(true);
    await drain();
    expect(errors).toEqual([]);

    const keyRecords = stored.filter(entry => entry.keyId === apiKey.id).map(entry => entry.record);
    expect(keyRecords).toHaveLength(1);
    expect(keyRecords[0]!.meta.error).toEqual({ kind: 'failed', reason: '[object Object]' });
  });
});
