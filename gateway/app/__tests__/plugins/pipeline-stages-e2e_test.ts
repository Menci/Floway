import { crc32 } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { createApp } from '../../src/app.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from '../../src/upstreams/index.ts';
import {
  pipelineStageRegistry,
  type PluginPipelineStep,
} from '@floway-dev/gateway-data-plane';
import {
  gatewayHttpError,
  gatewayOperationError,
  withInboundHttpResponseHeaders,
  type GatewayAuth,
  type GatewayModelCandidate,
  type GatewayServices,
  type InboundHttpRawBody,
  type InboundHttpResponseValue,
  type InboundProtocolResponse,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import {
  resetCompiledDataPlaneForTesting,
  setDispatchUpstreamOverridesForTesting,
  type UpstreamDispatchTestHandler,
} from '@floway-dev/gateway-data-plane/testing';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
} from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
  type PluginPipelineStageContribution,
} from '@floway-dev/gateway-plugins-shared';
import {
  saveUpstreamForTest,
  seedModelsCache,
} from '@floway-dev/gateway-repo/testing';
import { createAppTestHarness, type SetupOptions } from '@floway-dev/gateway-runtime/testing';
import {
  createStream,
  defineStep,
  getHeader,
  ok,
  required,
  service,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { getFileStore } from '@floway-dev/platform';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  protocolError,
  upstreamRegistry,
  type UpstreamModel,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';

const utf8 = new TextEncoder();

const buildZipArchive = (entries: Readonly<Record<string, string>>): Uint8Array => {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;
  let entryCount = 0;

  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = utf8.encode(name);
    const dataBytes = utf8.encode(text);
    const checksum = crc32(dataBytes) >>> 0;

    const localHeader = new ArrayBuffer(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, dataBytes.byteLength, true);
    lv.setUint32(22, dataBytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    new Uint8Array(localHeader, 30).set(nameBytes);

    const centralHeader = new ArrayBuffer(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, dataBytes.byteLength, true);
    cv.setUint32(24, dataBytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    new Uint8Array(centralHeader, 46).set(nameBytes);

    localChunks.push(new Uint8Array(localHeader), dataBytes);
    centralChunks.push(new Uint8Array(centralHeader));
    offset += localHeader.byteLength + dataBytes.byteLength;
    entryCount += 1;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entryCount, true);
  ev.setUint16(10, entryCount, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, new Uint8Array(eocd)]) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
};

interface TestPipelineStagePluginContext {
  readonly pluginId: string;
  readonly registerPipelineStage: (id: string, step: PluginPipelineStep) => void;
}

const packStagePluginArchive = (
  pluginId: string,
  stages: readonly PluginPipelineStageContribution[],
): Uint8Array => {
  const manifest: PluginManifest = {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: pluginId,
    name: `Plugin ${pluginId}`,
    version: '1.0.0',
    hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
    contributions: { pipelineStages: stages },
    server: { entry: 'server/index.mjs' },
  };
  return buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': 'export default () => ({ setup() {} });',
  });
};

const makeModel = (id: string, kind: 'generation' | 'embedding' = 'generation'): UpstreamModel => ({
  id,
  upstreamModelId: `${id}-wire`,
  kind,
  limits: { max_output_tokens: 4096, max_context_window_tokens: 128_000 },
  endpoints: kind === 'embedding'
    ? { openaiEmbeddings: {} }
    : {
        openaiChatCompletions: {},
        openaiResponses: {},
        anthropicMessages: {},
        geminiGenerateContent: {},
      },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: STUB_UPSTREAM_OPTIONS,
});

const makeCustomUpstreamRecord = (id: string, name: string, sortOrder: number): UpstreamRecord => ({
  id,
  kind: 'custom',
  name,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 180,
  config: {
    baseUrl: `https://${id}.example.com`,
    apiKey: 'sk-upstream',
    endpoints: {
      openaiChatCompletions: {},
      anthropicMessages: {},
      geminiGenerateContent: {},
      openaiEmbeddings: {},
    },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
  state: null,
});

const seedEnv = async (
  app: ReturnType<typeof createApp>['app'],
  upstreams: readonly { readonly record: UpstreamRecord; readonly models: readonly UpstreamModel[] }[],
  extraOptions?: Pick<SetupOptions, 'webSearchConfig'>,
) => {
  const harness = createAppTestHarness({ app, installDefaultMocks: false });
  const { repo } = await harness.setupAppTest({
    upstream: null,
    apiKey: {
      id: 'key_e2e',
      userId: 2,
      name: 'e2e',
      key: 'sk-e2e-test',
      serverSecret: 'ab'.repeat(32),
      createdAt: '2026-01-01T00:00:00.000Z',
      enabled: true,
      upstreamIds: null,
      deletedAt: null,
      dumpRetentionSeconds: null,
    },
    ...extraOptions,
  });

  for (const { record, models } of upstreams) {
    await saveUpstreamForTest(repo.upstreams, record);
    await seedModelsCache(repo.upstreams, record.id, {
      version: 1,
      revision: 1,
      fetchedAt: Date.now(),
      models,
    });
  }

  return { repo, fileStore: getFileStore() };
};

const makeChatStreamHandler = (
  onRequest: (req: Parameters<UpstreamDispatchTestHandler<'openaiChatCompletions'>>[0]) => string,
): UpstreamDispatchTestHandler<'openaiChatCompletions'> =>
  async (req, scope) => {
    const content = onRequest(req);
    const stream = createStream(scope, () => (async function* () {
      yield ok({
        id: 'chatcmpl-upstream',
        object: 'chat.completion.chunk' as const,
        created: 1_700_000_000,
        model: req.model.id,
        choices: [{ index: 0, delta: { role: 'assistant' as const, content }, finish_reason: 'stop' as const }],
      });
    })());
    return {
      response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
    };
  };

const makeGeminiStreamHandler = (
  onRequest: (req: Parameters<UpstreamDispatchTestHandler<'geminiGenerateContent'>>[0]) => string,
): UpstreamDispatchTestHandler<'geminiGenerateContent'> =>
  async (req, scope) => {
    const text = onRequest(req);
    const stream = createStream(scope, () => (async function* () {
      yield ok({
        candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      });
    })());
    return {
      response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
    };
  };

const makeEmbeddingsHandler = (): UpstreamDispatchTestHandler<'openaiEmbeddings'> =>
  async req => ({
    response: operationOk(
      { status: 200, headers: [['content-type', 'application/json']] },
      { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: req.model.id },
    ),
  });

describe('data-plane plugin pipeline stages E2E', () => {
  const setupHandlers = new Map<string, (ctx: TestPipelineStagePluginContext) => void>();

  beforeEach(() => {
    setupHandlers.clear();
    upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_REGISTRATIONS.map(reg => reg.runtime));
    pipelineStageRegistry.clearAllForTesting();
    resetCompiledDataPlaneForTesting();
    setDispatchUpstreamOverridesForTesting(null);

    const loader: PluginServerLoader = {
      loadServerModule({ pluginId }) {
        return Promise.resolve({
          setup(ctx) {
            setupHandlers.get(pluginId)?.(ctx as unknown as TestPipelineStagePluginContext);
          },
        });
      },
      evictServerModule() {},
    };
    initPluginServerLoader(loader);
  });

  afterEach(() => {
    setDispatchUpstreamOverridesForTesting(null);
    pipelineStageRegistry.clearAllForTesting();
    resetCompiledDataPlaneForTesting();
    resetPluginServerLoaderForTesting();
    upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_REGISTRATIONS.map(reg => reg.runtime));
  });

  test('before-read-body enforces inbound.http.maxBodyBytes with HTTP 413 on declared Content-Length, chunked streams, Anthropic, and Gemini action branches', async () => {
    const { app, pluginManager } = createApp();
    const { repo, fileStore } = await seedEnv(app, [
      { record: makeCustomUpstreamRecord('up_1', 'Primary', 0), models: [makeModel('gpt-test')] },
    ]);

    const bodyLimitStage = defineStep({
      name: 'acme:body-limit',
      request: {
        provides: {
          'inbound.http.maxBodyBytes': required<number>(),
        },
      },
      execute: async (req, scope) => await scope.next({ ...req, 'inbound.http.maxBodyBytes': 64 }),
    });

    setupHandlers.set('acme.limit', ctx => {
      ctx.registerPipelineStage('acme.limit:body-limit', bodyLimitStage);
    });

    const install = await pluginManager.installOrUpdate(
      packStagePluginArchive('acme.limit', [
        {
          id: 'acme.limit:body-limit',
          anchor: 'before-read-body',
          routes: ['openaiChatCompletions', 'anthropicMessages', 'geminiGenerateContent'],
        },
      ]),
      repo,
      fileStore,
    );
    expect(install.report.serverStatus).toBe('active');

    setDispatchUpstreamOverridesForTesting(new Map([
      ['custom', { openaiChatCompletions: makeChatStreamHandler(() => 'within-limit-ok') }],
    ]));

    let declaredPulls = 0;
    let declaredCancelled = false;
    const declaredStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        declaredPulls += 1;
        controller.enqueue(utf8.encode('x'.repeat(100)));
        controller.close();
      },
      cancel() {
        declaredCancelled = true;
      },
    }, { highWaterMark: 0 });
    const declaredRes = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
        'content-length': '200',
      },
      body: declaredStream,
      // @ts-expect-error undici streaming request
      duplex: 'half',
    });
    expect(declaredRes.status).toBe(413);
    expect(declaredPulls).toBe(0);
    expect(declaredCancelled).toBe(true);
    expect(await declaredRes.json()).toEqual({
      error: {
        type: 'api_error',
        message: expect.stringContaining('64'),
      },
    });

    const chunkList = [
      utf8.encode('{"model":"gpt-test","messages":['), // 32 bytes
      utf8.encode('{"role":"user","content":"123456789012345678901234567890"}]}'), // +60 = 92 bytes -> trips 413
    ];
    let pulledCount = 0;
    let streamCancelled = false;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunkList[pulledCount];
        pulledCount += 1;
        if (next === undefined) {
          // Leave the upload open until `servePipelineHttp` cancels the body on 413.
          return new Promise<void>(() => {});
        }
        controller.enqueue(next);
      },
      cancel() {
        streamCancelled = true;
      },
    }, { highWaterMark: 0 });
    const chunkedRes = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: chunkedStream,
      // @ts-expect-error undici streaming request
      duplex: 'half',
    });
    expect(chunkedRes.status).toBe(413);
    expect(streamCancelled).toBe(true);
    expect(await chunkedRes.json()).toEqual({
      error: {
        type: 'api_error',
        message: expect.stringContaining('64'),
      },
    });

    const anthropic413 = await app.request('http://localhost/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-test', max_tokens: 10, messages: [{ role: 'user', content: 'a'.repeat(100) }] }),
    });
    expect(anthropic413.status).toBe(413);
    expect(await anthropic413.json()).toEqual({
      type: 'error',
      error: {
        type: 'api_error',
        message: expect.stringContaining('64'),
      },
      request_id: expect.stringMatching(/^req_/),
    });

    const geminiGenerate413 = await app.request('http://localhost/v1beta/models/gpt-test:generateContent', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'g'.repeat(100) }] }] }),
    });
    expect(geminiGenerate413.status).toBe(413);
    expect(await geminiGenerate413.json()).toEqual({
      error: {
        code: 413,
        status: 'INVALID_ARGUMENT',
        message: expect.stringContaining('64'),
      },
    });

    const geminiCount413 = await app.request('http://localhost/v1beta/models/gpt-test:countTokens', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'c'.repeat(100) }] }] }),
    });
    expect(geminiCount413.status).toBe(413);
    expect(await geminiCount413.json()).toEqual({
      error: {
        code: 413,
        status: 'INVALID_ARGUMENT',
        message: expect.stringContaining('64'),
      },
    });

    const okRes = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-test', messages: [] }),
    });
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json() as { choices: Array<{ message: { content: string } }> };
    expect(okJson.choices[0]?.message.content).toBe('within-limit-ok');
  });

  test('after-parse rewrites modelId and patches parsed payload before routing, respecting deterministic (order, id) execution', async () => {
    const { app, pluginManager } = createApp();
    const { repo, fileStore } = await seedEnv(app, [
      { record: makeCustomUpstreamRecord('up_1', 'Primary', 0), models: [makeModel('gpt-rewritten')] },
    ]);

    const executionOrder: string[] = [];

    const firstStage = defineStep({
      name: 'acme:order-first',
      request: {
        needs: {
          modelId: required<string>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
        provides: {
          modelId: required<string>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
      },
      execute: async (req, scope) => {
        executionOrder.push('first');
        return await scope.next({
          ...req,
          modelId: req.modelId === 'gpt-alias' ? 'gpt-intermediate' : req.modelId,
          payload: { ...req.payload, temperature: 0.5 },
        });
      },
    });

    const secondStage = defineStep({
      name: 'acme:order-second',
      request: {
        needs: {
          modelId: required<string>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
        provides: {
          modelId: required<string>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
      },
      execute: async (req, scope) => {
        executionOrder.push('second');
        return await scope.next({
          ...req,
          modelId: req.modelId === 'gpt-intermediate' ? 'gpt-rewritten' : req.modelId,
          payload: { ...req.payload, temperature: 0.25 },
        });
      },
    });

    setupHandlers.set('acme.patch', ctx => {
      ctx.registerPipelineStage('acme.patch:b-second', secondStage);
      ctx.registerPipelineStage('acme.patch:a-first', firstStage);
    });

    const install = await pluginManager.installOrUpdate(
      packStagePluginArchive('acme.patch', [
        { id: 'acme.patch:b-second', anchor: 'after-parse', routes: ['openaiChatCompletions'], order: 10 },
        { id: 'acme.patch:a-first', anchor: 'after-parse', routes: ['openaiChatCompletions'], order: -10 },
      ]),
      repo,
      fileStore,
    );
    expect(install.report.serverStatus).toBe('active');

    let seenModelId = '';
    let seenTemperature: unknown;
    setDispatchUpstreamOverridesForTesting(new Map([
      ['custom', {
        openaiChatCompletions: makeChatStreamHandler(req => {
          seenModelId = req.model.id;
          seenTemperature = req.payload.temperature;
          return `served:${req.model.id}`;
        }),
      }],
    ]));

    const res = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-alias', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(executionOrder).toEqual(['first', 'second']);
    expect(seenModelId).toBe('gpt-rewritten');
    expect(seenTemperature).toBe(0.25);
  });

  test('WeakMap<GatewayAuth, State> carries private cross-anchor state across flat routes (openaiChatCompletions) and internal-branch routes (geminiGenerateContent and alphaSearch)', async () => {
    const { app, pluginManager } = createApp();
    const { repo, fileStore } = await seedEnv(
      app,
      [
        { record: makeCustomUpstreamRecord('up_blocked', 'Blocked', 0), models: [makeModel('gpt-shared')] },
        { record: makeCustomUpstreamRecord('up_allowed', 'Allowed', 1), models: [makeModel('gpt-shared')] },
      ],
      {
        webSearchConfig: {
          backend: 'disabled',
          tavily: { apiKey: '' },
          microsoftWebIq: { apiKey: '' },
          jina: { apiKey: '' },
          deepseek: { apiKey: '' },
          passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_allowed', model: 'gpt-shared' },
        },
      },
    );

    interface TraceState {
      origin?: string;
      tag?: string;
      respTag?: string;
    }
    const traceStateByAuth = new WeakMap<GatewayAuth, TraceState>();
    const stateFor = (auth: GatewayAuth): TraceState => {
      let state = traceStateByAuth.get(auth);
      if (state === undefined) {
        state = {};
        traceStateByAuth.set(auth, state);
      }
      return state;
    };

    const beforeReadBodyStage = defineStep({
      name: 'acme:trace-before-body',
      services: service<GatewayServices>(),
      request: {
        needs: { 'inbound.http.url': required<string>() },
        provides: { 'inbound.http.maxBodyBytes': required<number>() },
      },
      response: {
        needs: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        provides: { 'inbound.http.response': required<InboundHttpResponseValue>() },
      },
      execute: async (req, scope) => {
        const pathname = new URL(req['inbound.http.url']).pathname;
        stateFor(scope.services.auth).origin = `before:${pathname}`;
        const res = await scope.next({
          ...req,
          'inbound.http.maxBodyBytes': 4096,
        });
        const respTag = stateFor(scope.services.auth).respTag;
        if (respTag === undefined) return res;
        const inner = res['inbound.http.response'];
        return {
          ...res,
          'inbound.http.response': withInboundHttpResponseHeaders(
            inner,
            setHeader(inner.head.headers, 'x-plugin-resp-tag', respTag),
          ),
        };
      },
    });

    const afterParseChatStage = defineStep({
      name: 'acme:trace-after-parse-chat',
      services: service<GatewayServices>(),
      request: {
        needs: { modelId: required<string>() },
      },
      execute: async (req, scope) => {
        stateFor(scope.services.auth).tag = `chat:${req.modelId}`;
        return await scope.next(req);
      },
    });

    const afterParseSearchStage = defineStep({
      name: 'acme:trace-after-parse-search',
      services: service<GatewayServices>(),
      request: {
        needs: { payload: required<{ readonly query?: string }>() },
      },
      execute: async (req, scope) => {
        stateFor(scope.services.auth).tag = `search:${req.payload.query ?? 'empty'}`;
        return await scope.next(req);
      },
    });

    const afterRoutingStage = defineStep({
      name: 'acme:trace-after-routing',
      services: service<GatewayServices>(),
      request: {
        needs: { candidates: required<readonly GatewayModelCandidate[]>() },
      },
      execute: async (req, scope) => {
        const state = stateFor(scope.services.auth);
        state.tag = `${state.tag ?? state.origin ?? 'none'}:c${req.candidates.length}`;
        return await scope.next(req);
      },
    });

    const perAttemptGateAndInject = defineStep({
      name: 'acme:per-attempt-gate',
      services: service<GatewayServices>(),
      request: {
        needs: {
          'inbound.http.headers': required<HttpHeaders>(),
          candidate: required<GatewayModelCandidate>(),
        },
        provides: {
          'inbound.http.headers': required<HttpHeaders>(),
        },
      },
      shortCircuit: {
        response: required<ReturnType<typeof protocolError>>(),
      },
      execute: async (req, scope) => {
        if (req.candidate.upstream.id === 'up_blocked') {
          return {
            response: protocolError(503, openaiErrorBody('Gated by plugin.', 'server_error')),
          };
        }
        const state = stateFor(scope.services.auth);
        const combined = `${state.origin ?? 'none'}|${state.tag ?? 'none'}@${req.candidate.upstream.id}`;
        state.respTag = `upward:${combined}`;
        return await scope.next({
          ...req,
          'inbound.http.headers': setHeader(
            req['inbound.http.headers'],
            'x-plugin-trace',
            combined,
          ),
        });
      },
    });

    setupHandlers.set('acme.trace', ctx => {
      ctx.registerPipelineStage('acme.trace:before-body', beforeReadBodyStage);
      ctx.registerPipelineStage('acme.trace:after-parse-chat', afterParseChatStage);
      ctx.registerPipelineStage('acme.trace:after-parse-search', afterParseSearchStage);
      ctx.registerPipelineStage('acme.trace:after-routing', afterRoutingStage);
      ctx.registerPipelineStage('acme.trace:per-attempt-gate', perAttemptGateAndInject);
    });

    const installTrace = await pluginManager.installOrUpdate(
      packStagePluginArchive('acme.trace', [
        {
          id: 'acme.trace:before-body',
          anchor: 'before-read-body',
          routes: ['openaiChatCompletions', 'geminiGenerateContent', 'alphaSearch'],
        },
        {
          id: 'acme.trace:after-parse-chat',
          anchor: 'after-parse',
          routes: ['openaiChatCompletions', 'geminiGenerateContent'],
        },
        {
          id: 'acme.trace:after-parse-search',
          anchor: 'after-parse',
          routes: ['alphaSearch'],
        },
        {
          id: 'acme.trace:after-routing',
          anchor: 'after-routing',
          routes: ['openaiChatCompletions', 'geminiGenerateContent', 'alphaSearch'],
        },
        {
          id: 'acme.trace:per-attempt-gate',
          anchor: 'per-attempt',
          routes: ['openaiChatCompletions', 'geminiGenerateContent', 'alphaSearch'],
        },
      ]),
      repo,
      fileStore,
    );
    expect(installTrace.report.serverStatus).toBe('active');
    expect(installTrace.report.diagnostics).toEqual([]);

    const seenChatCalls: Array<{ readonly upstreamId: string; readonly traceHeader: string | undefined }> = [];
    let seenGeminiTrace: string | undefined;
    let seenGeminiCountTrace: string | undefined;
    let seenAlphaSearchTrace: string | undefined;
    setDispatchUpstreamOverridesForTesting(new Map([
      ['custom', {
        openaiChatCompletions: makeChatStreamHandler(req => {
          seenChatCalls.push({
            upstreamId: req.upstream.id,
            traceHeader: getHeader(req['inbound.http.headers'], 'x-plugin-trace'),
          });
          return 'ok';
        }),
        geminiGenerateContent: makeGeminiStreamHandler(req => {
          seenGeminiTrace = getHeader(req['inbound.http.headers'], 'x-plugin-trace');
          return 'gemini-ok';
        }),
        geminiGenerateContentCountTokens: async req => {
          seenGeminiCountTrace = getHeader(req['inbound.http.headers'], 'x-plugin-trace');
          return {
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              { totalTokens: 7 },
            ),
          };
        },
        alphaSearch: async req => {
          seenAlphaSearchTrace = getHeader(req['inbound.http.headers'], 'x-plugin-trace');
          return {
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              { kind: 'json', value: { encrypted_output: null, output: 'search-ok' } },
            ),
          };
        },
      }],
    ]));

    const chatRes = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-shared', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatRes.status).toBe(200);
    const expectedChatTrace = 'before:/v1/chat/completions|chat:gpt-shared:c2@up_allowed';
    expect(seenChatCalls).toEqual([{
      upstreamId: 'up_allowed',
      traceHeader: expectedChatTrace,
    }]);
    expect(chatRes.headers.get('x-plugin-resp-tag')).toBe(`upward:${expectedChatTrace}`);

    const geminiRes = await app.request('http://localhost/v1beta/models/gpt-shared:generateContent', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(geminiRes.status).toBe(200);
    const expectedGeminiTrace = 'before:/v1beta/models/gpt-shared:generateContent|chat:gpt-shared:c2@up_allowed';
    expect(seenGeminiTrace).toBe(expectedGeminiTrace);
    expect(geminiRes.headers.get('x-plugin-resp-tag')).toBe(`upward:${expectedGeminiTrace}`);

    const geminiCountRes = await app.request('http://localhost/v1beta/models/gpt-shared:countTokens', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'count' }] }] }),
    });
    expect(geminiCountRes.status).toBe(200);
    expect(await geminiCountRes.json()).toEqual({ totalTokens: 7 });
    const expectedGeminiCountTrace = 'before:/v1beta/models/gpt-shared:countTokens|chat:gpt-shared:c2@up_allowed';
    expect(seenGeminiCountTrace).toBe(expectedGeminiCountTrace);
    expect(geminiCountRes.headers.get('x-plugin-resp-tag')).toBe(`upward:${expectedGeminiCountTrace}`);

    const searchRes = await app.request('http://localhost/alpha/search', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query: 'floway' }),
    });
    expect(searchRes.status).toBe(200);
    expect(await searchRes.json()).toEqual({ encrypted_output: null, output: 'search-ok' });
    const expectedSearchTrace = 'before:/alpha/search|search:floway:c1@up_allowed';
    expect(seenAlphaSearchTrace).toBe(expectedSearchTrace);
    expect(searchRes.headers.get('x-plugin-resp-tag')).toBe(`upward:${expectedSearchTrace}`);
  });

  test('Workers lazy mode activates matching pipelineStage plugins via withPluginLease and cleans up on disable', async () => {
    const { app, pluginManager } = createApp({
      pluginManagerOptions: {
        activationMode: 'lazy',
      },
    });
    const { repo, fileStore } = await seedEnv(app, [
      {
        record: makeCustomUpstreamRecord('up_1', 'Primary', 0),
        models: [makeModel('gpt-test', 'generation'), makeModel('embed-test', 'embedding')],
      },
    ]);

    const chatHeaderStage = defineStep({
      name: 'lazy:chat-header',
      request: {
        needs: { 'inbound.http.headers': required<HttpHeaders>() },
        provides: { 'inbound.http.headers': required<HttpHeaders>() },
      },
      execute: async (req, scope) => await scope.next({
        ...req,
        'inbound.http.headers': setHeader(req['inbound.http.headers'], 'x-lazy-chat', 'active'),
      }),
    });

    setupHandlers.set('lazy.chat', ctx => {
      ctx.registerPipelineStage('lazy.chat:header', chatHeaderStage);
    });

    const installedChat = await pluginManager.installOrUpdate(
      packStagePluginArchive('lazy.chat', [
        { id: 'lazy.chat:header', anchor: 'after-parse', routes: ['openaiChatCompletions'] },
      ]),
      repo,
      fileStore,
    );
    expect(installedChat.report.serverStatus).toBe('standby');
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const seenChatHeaders: Array<string | undefined> = [];
    setDispatchUpstreamOverridesForTesting(new Map([
      ['custom', {
        openaiEmbeddings: makeEmbeddingsHandler(),
        openaiChatCompletions: makeChatStreamHandler(req => {
          seenChatHeaders.push(getHeader(req['inbound.http.headers'], 'x-lazy-chat'));
          return 'ok';
        }),
      }],
    ]));

    const embRes = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'embed-test', input: 'hello' }),
    });
    expect(embRes.status).toBe(200);
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const chatRes1 = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatRes1.status).toBe(200);
    expect(seenChatHeaders.at(-1)).toBe('active');
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual(['lazy.chat']);

    await pluginManager.setEnabled('lazy.chat', false, repo, fileStore);

    const chatRes2 = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatRes2.status).toBe(200);
    expect(seenChatHeaders.at(-1)).toBeUndefined();
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);
  });

  test('one protocol-agnostic stage renders native OpenAI, Anthropic, and Gemini JSON envelopes at both before-read-body and after-routing', async () => {
    const { app, pluginManager } = createApp();
    const { repo, fileStore } = await seedEnv(app, [
      {
        record: makeCustomUpstreamRecord('up_1', 'Primary', 0),
        models: [makeModel('gpt-test')],
      },
    ]);

    const earlyPolicyStage = defineStep({
      name: 'acme.policy:early-block',
      request: {
        needs: {
          'inbound.http.headers': required<HttpHeaders>(),
          'inbound.http.raw': required<InboundHttpRawBody>(),
        },
      },
      shortCircuit: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
      execute: async (req, scope) => {
        if (getHeader(req['inbound.http.headers'], 'x-policy-stage') === 'before-read-body') {
          if (req['inbound.http.raw'] !== null) scope.discard(req['inbound.http.raw']);
          return {
            'inbound.http.response': gatewayHttpError(
              403,
              'Blocked by policy before body read.',
              [['x-policy-hit', 'early']],
            ),
          };
        }
        return await scope.next(req);
      },
    });

    const routingPolicyStage = defineStep({
      name: 'acme.policy:routing-quota',
      services: service<GatewayServices>(),
      request: {
        needs: {
          'inbound.http.headers': required<HttpHeaders>(),
          candidates: required<readonly GatewayModelCandidate[]>(),
        },
      },
      shortCircuit: {
        response: required<InboundProtocolResponse>(),
      },
      execute: async (req, scope) => {
        if (getHeader(req['inbound.http.headers'], 'x-policy-stage') === 'after-routing') {
          return {
            response: gatewayOperationError(429, 'Quota exceeded after routing.', [
              ['retry-after', '42'],
              ['x-policy-hit', 'routing'],
            ]),
          };
        }
        return await scope.next(req);
      },
    });

    setupHandlers.set('acme.policy', ctx => {
      ctx.registerPipelineStage('acme.policy:early-block', earlyPolicyStage);
      ctx.registerPipelineStage('acme.policy:routing-quota', routingPolicyStage);
    });

    const targetRoutes = [
      'openaiChatCompletions',
      'anthropicMessages',
      'geminiGenerateContent',
    ] as const;

    const installed = await pluginManager.installOrUpdate(
      packStagePluginArchive('acme.policy', [
        { id: 'acme.policy:early-block', anchor: 'before-read-body', routes: targetRoutes },
        { id: 'acme.policy:routing-quota', anchor: 'after-routing', routes: targetRoutes },
      ]),
      repo,
      fileStore,
    );
    expect(installed.report.serverStatus).toBe('active');
    expect(installed.report.diagnostics).toEqual([]);

    const earlyOpenAi = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'before-read-body',
      },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(earlyOpenAi.status).toBe(403);
    expect(earlyOpenAi.headers.get('x-policy-hit')).toBe('early');
    expect(await earlyOpenAi.json()).toEqual({
      error: {
        message: 'Blocked by policy before body read.',
        type: 'api_error',
      },
    });

    const earlyAnthropic = await app.request('http://localhost/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'before-read-body',
      },
      body: JSON.stringify({ model: 'gpt-test', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(earlyAnthropic.status).toBe(403);
    expect(earlyAnthropic.headers.get('x-policy-hit')).toBe('early');
    expect(await earlyAnthropic.json()).toEqual({
      type: 'error',
      error: {
        type: 'api_error',
        message: 'Blocked by policy before body read.',
      },
      request_id: expect.stringMatching(/^req_/),
    });

    const earlyGemini = await app.request('http://localhost/v1beta/models/gpt-test:generateContent', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'before-read-body',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(earlyGemini.status).toBe(403);
    expect(earlyGemini.headers.get('x-policy-hit')).toBe('early');
    expect(await earlyGemini.json()).toEqual({
      error: {
        code: 403,
        message: 'Blocked by policy before body read.',
        status: 'PERMISSION_DENIED',
      },
    });

    const routingOpenAi = await app.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'after-routing',
      },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(routingOpenAi.status).toBe(429);
    expect(routingOpenAi.headers.get('retry-after')).toBe('42');
    expect(routingOpenAi.headers.get('x-policy-hit')).toBe('routing');
    expect(await routingOpenAi.json()).toEqual({
      error: {
        message: 'Quota exceeded after routing.',
        type: 'api_error',
      },
    });

    const routingAnthropic = await app.request('http://localhost/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'after-routing',
      },
      body: JSON.stringify({ model: 'gpt-test', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(routingAnthropic.status).toBe(429);
    expect(routingAnthropic.headers.get('retry-after')).toBe('42');
    expect(routingAnthropic.headers.get('x-policy-hit')).toBe('routing');
    expect(await routingAnthropic.json()).toEqual({
      type: 'error',
      error: {
        type: 'api_error',
        message: 'Quota exceeded after routing.',
      },
      request_id: expect.stringMatching(/^req_/),
    });

    const routingGemini = await app.request('http://localhost/v1beta/models/gpt-test:generateContent', {
      method: 'POST',
      headers: {
        'x-goog-api-key': 'sk-e2e-test',
        'content-type': 'application/json',
        'x-policy-stage': 'after-routing',
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(routingGemini.status).toBe(429);
    expect(routingGemini.headers.get('retry-after')).toBe('42');
    expect(routingGemini.headers.get('x-policy-hit')).toBe('routing');
    expect(await routingGemini.json()).toEqual({
      error: {
        code: 429,
        message: 'Quota exceeded after routing.',
        status: 'RESOURCE_EXHAUSTED',
      },
    });
  });
});
