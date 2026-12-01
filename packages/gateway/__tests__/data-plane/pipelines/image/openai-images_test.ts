import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../src/data-plane/pipelines/common/facts.ts';
import {
  createGatewayServices,
  createSubRequestServices,
  type GatewayServices,
} from '../../../../src/data-plane/pipelines/common/services.ts';
import { stripAuthHeadersStage } from '../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { createOpenAIImagesEditsHttpPipeline } from '../../../../src/data-plane/pipelines/image/openai-images-edits/http.ts';
import { createOpenAIImagesEditsOperationEntry } from '../../../../src/data-plane/pipelines/image/openai-images-edits/operation.ts';
import { createOpenAIImagesGenerationsHttpPipeline } from '../../../../src/data-plane/pipelines/image/openai-images-generations/http.ts';
import { createOpenAIImagesGenerationsOperationEntry } from '../../../../src/data-plane/pipelines/image/openai-images-generations/operation.ts';
import { openDumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { tokenCountsFromUsage } from '../../../../src/repo/usage-metrics.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
  type Pipeline,
} from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsPayload, OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  serializeOpenAIImagesEditsBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '22'.repeat(32);

const wrapHttpHandlerAsEntry = (
  handler: Pipeline<
    HttpPipelineEntryInput,
    HttpPipelineEntryOutput,
    GatewayServices,
    keyof HttpPipelineEntryInput,
    keyof HttpPipelineEntryOutput
  >,
): HttpPipelineEntry => asEntry(gatewayBaseFacts.compose('test-images-http-entry', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [stripAuthHeadersStage],
  ending: gatewayBaseFacts.defineStage({
    name: 'test-images-dispatch',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
    },
    into: {
      handler: {
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => await scope.into.handler(facts),
  }),
  targets: { handler },
}));

const makeUpstreamRecord = (id: string, baseUrl: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl, apiKey: 'sk-img', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const makeImagesPlugin = (options?: {
  readonly onEditsPayload?: (payload: OpenAIImagesEditsPayload) => void;
}): UpstreamPlugin => {
  const genSpace = upstreamOperationFacts<'openaiImagesGenerations'>();
  const genPipeline = genSpace.compose('test-custom:images-generations', {
    entry: upstreamEntrySlots<'openaiImagesGenerations'>(),
    exit: upstreamExitSlots<'openaiImagesGenerations'>(),
    stages: [
      createUpstreamDialStage<'openaiImagesGenerations'>({
        name: 'test-custom:images-generations:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => ({
          ok: true,
          value: {
            url: `${(upstream.config as { baseUrl: string }).baseUrl}/v1/images/generations`,
            headers: [...headers, ['content-type', 'application/json']],
            body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
          },
        }),
        parse: defaultParseResponseConfig('openaiImagesGenerations'),
      }),
    ],
    ending: httpTerminal,
  });

  const editSpace = upstreamOperationFacts<'openaiImagesEdits'>();
  const editPipeline = editSpace.compose('test-custom:images-edits', {
    entry: upstreamEntrySlots<'openaiImagesEdits'>(),
    exit: upstreamExitSlots<'openaiImagesEdits'>(),
    stages: [
      createUpstreamDialStage<'openaiImagesEdits'>({
        name: 'test-custom:images-edits:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => {
          options?.onEditsPayload?.(payload);
          const encoded = serializeOpenAIImagesEditsBody(payload, model.upstreamModelId);
          return {
            ok: true,
            value: {
              url: `${(upstream.config as { baseUrl: string }).baseUrl}/v1/images/edits`,
              headers: [...headers, ['content-type', encoded.contentType]],
              body: encoded.body,
            },
          };
        },
        parse: defaultParseResponseConfig('openaiImagesEdits'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: {
      openaiImagesGenerations: genPipeline,
      openaiImagesEdits: editPipeline,
    },
    getModels: async () => [],
  };
};

const setupImagesEnv = async (
  fetcher: Fetcher,
  options?: { readonly onEditsPayload?: (payload: OpenAIImagesEditsPayload) => void },
) => {
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_images',
    userId: user.id,
    name: 'images-key',
    key: 'sk-images-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);

  const model: UpstreamModel = {
    id: 'gpt-image-2',
    upstreamModelId: 'gpt-image-2-up',
    limits: {},
    kind: 'image',
    endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
  };
  await repo.upstreams.insert({
    upstream: makeUpstreamRecord('up-img', 'https://images.test'),
    modelsWrite: {
      models: [{ model, source: 'manual' }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });

  const plugins = { custom: makeImagesPlugin(options) } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
  const services = createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => fetcher,
    unwrappedFetcher: async () => fetcher,
  });
  const background: Promise<unknown>[] = [];
  const genEntry = wrapHttpHandlerAsEntry(createOpenAIImagesGenerationsHttpPipeline(plugins));
  const editEntry = wrapHttpHandlerAsEntry(createOpenAIImagesEditsHttpPipeline(plugins));

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/images/generations', c => servePipelineHttp(c, {
    entry: genEntry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiImagesGenerations.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));
  app.post('/v1/images/edits', c => servePipelineHttp(c, {
    entry: editEntry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiImagesEdits.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, apiKey, user, plugins, services, background, flush };
};

describe('image/openai-images-generations & image/openai-images-edits pipelines', () => {
  it('handles scalar JSON and SSE streaming image generations, preserving event names and modality-split usage', async () => {
    let mode: 'scalar' | 'stream' = 'scalar';
    const fetcher: Fetcher = async () => {
      if (mode === 'scalar') {
        return Response.json({
          data: [{ b64_json: 'aGVsbG8=' }],
          usage: {
            input_tokens: 15,
            input_tokens_details: { text_tokens: 5, image_tokens: 10 },
            output_tokens: 50,
            output_tokens_details: { text_tokens: 0, image_tokens: 50 },
          },
        });
      }
      const sse = [
        'event: image_generation.partial_image',
        'data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"cGFydA=="}',
        '',
        'event: image_generation.completed',
        'data: {"type":"image_generation.completed","b64_json":"ZG9uZQ==","usage":{"input_tokens":8,"output_tokens":32}}',
        '',
      ].join('\n');
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-img-trace': 'stream-1' },
      });
    };

    const { app, repo, flush } = await setupImagesEnv(fetcher);

    // Scalar JSON
    mode = 'scalar';
    const scalarRes = await app.request('/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-2', prompt: 'a shiba in space' }),
    });
    expect(scalarRes.status).toBe(200);
    expect(await scalarRes.json()).toMatchObject({ data: [{ b64_json: 'aGVsbG8=' }] });
    await flush();
    const usageAfterScalar = await repo.usage.listAll();
    expect(usageAfterScalar).toHaveLength(1);
    expect(tokenCountsFromUsage(usageAfterScalar[0]!)).toEqual({
      input: 5,
      input_image: 10,
      output_image: 50,
    });

    // SSE stream
    mode = 'stream';
    const streamRes = await app.request('/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-2', prompt: 'a shiba in space', stream: true }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('x-img-trace')).toBe('stream-1');
    const streamText = await streamRes.text();
    expect(streamText).toContain('event: image_generation.partial_image\n');
    expect(streamText).toContain('event: image_generation.completed\n');
    await flush();

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(2);
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({
      input: 13,
      input_image: 10,
      output: 32,
      output_image: 50,
    });
    const perfRows = await repo.performance.listAll();
    expect(perfRows[0]).toMatchObject({ operation: 'image_generation', requests: 2, neutral: 2, errorsNoOutput: 0 });
  });

  it('parses multipart image edits into byte-valued MultipartFile facts and JSON image edits references, rejecting malformed uploads', async () => {
    const capturedPayloads: OpenAIImagesEditsPayload[] = [];
    let observedUpstreamForm: FormData | undefined;
    let observedUpstreamJson: Record<string, unknown> | undefined;

    const fetcher: Fetcher = async (_url, init) => {
      const headers = new Headers(init?.headers);
      const ct = headers.get('content-type') ?? '';
      if (ct.startsWith('multipart/form-data')) {
        observedUpstreamForm = await new Response(init?.body as BodyInit, { headers }).formData();
      } else {
        observedUpstreamJson = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<string, unknown>;
      }
      return Response.json({
        data: [{ b64_json: 'ZWRpdGVk' }],
        usage: { input_tokens: 7, output_tokens: 11 },
      });
    };

    const { app, repo, flush } = await setupImagesEnv(fetcher, {
      onEditsPayload: payload => { capturedPayloads.push(payload); },
    });

    // 1. Multipart upload -> byte-valued MultipartFile with zero File handles stored.
    const form = new FormData();
    form.append('model', 'gpt-image-2');
    form.append('prompt', 'add aurora');
    form.append('image', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'photo.png');
    form.append('mask', new Blob([new Uint8Array([4, 5])], { type: 'image/png' }), 'mask.png');

    const mpRes = await app.request('/v1/images/edits', { method: 'POST', body: form });
    expect(mpRes.status).toBe(200);
    expect(capturedPayloads[0]?.images[0]).toEqual({
      type: 'upload',
      file: { name: 'photo.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
    });
    expect(capturedPayloads[0]?.mask).toEqual({
      type: 'upload',
      file: { name: 'mask.png', mediaType: 'image/png', bytes: new Uint8Array([4, 5]) },
    });
    expect(observedUpstreamForm?.get('model')).toBe('gpt-image-2-up');

    // 2. JSON images references (inline data URL + remote reference).
    const jsonRes = await app.request('/v1/images/edits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-image-2',
        prompt: 'blend both',
        images: [
          { image_url: 'data:image/png;base64,AQID' },
          { file_id: 'file-123' },
        ],
      }),
    });
    expect(jsonRes.status).toBe(200);
    expect(capturedPayloads[1]?.images[0]?.type).toBe('inline');
    expect(capturedPayloads[1]?.images[1]?.type).toBe('reference');
    expect(observedUpstreamJson?.model).toBe('gpt-image-2-up');

    // 3. Invalid multipart body (bare catch -> 400).
    const brokenMp = await app.request('/v1/images/edits', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=broken' },
      body: 'not-multipart',
    });
    expect(brokenMp.status).toBe(400);

    // 4. Unsupported content-type -> 400.
    const badCt = await app.request('/v1/images/edits', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(badCt.status).toBe(400);

    await flush();
    const perfRows = await repo.performance.listAll();
    expect(perfRows[0]).toMatchObject({ operation: 'image_edit', requests: 2, neutral: 2 });
  });

  it('runs operation.ts entries via scope.run with createSubRequestServices, zero serve.startedAt, exact { http, outcome } exit, and zero custody leaks', async () => {
    const fetcher: Fetcher = async url => {
      if (url.endsWith('/images/generations')) {
        return new Response(
          'event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"b2s=","usage":{"input_tokens":6,"output_tokens":9}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({
        data: [{ b64_json: 'ZWRpdA==' }],
        usage: { input_tokens: 4, output_tokens: 8 },
      });
    };

    const { repo, apiKey, user, plugins, services } = await setupImagesEnv(fetcher);
    const genOpEntry = createOpenAIImagesGenerationsOperationEntry(plugins);
    const editOpEntry = createOpenAIImagesEditsOperationEntry(plugins);

    const subServices = createSubRequestServices(services);
    expect(subServices.dump).toBeUndefined();

    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { waitUntilWork.push(work); },
    });

    // Reject synthetic 'serve.startedAt' at checkEntry.
    expect(() => host.run(
      genOpEntry,
      {
        'http.headers': [],
        auth: { apiKey, user },
        requestedModel: 'gpt-image-2',
        payload: { model: 'gpt-image-2', prompt: 'test' },
        'serve.startedAt': Date.now(),
      } as never,
      { services: subServices },
    )).toThrow(/undeclared "serve\.startedAt"/);

    // Streaming image generation sub-request returns exact { http, outcome } and records usage cleanly.
    const genCall = host.run(genOpEntry, {
      'http.headers': [],
      auth: { apiKey, user },
      requestedModel: 'gpt-image-2',
      payload: { model: 'gpt-image-2', prompt: 'cat', stream: true },
    }, { services: subServices });
    const genAns = await genCall;
    expect(Object.keys(genAns).sort()).toEqual(['http', 'outcome']);
    expect(genAns.outcome.kind).toBe('stream');
    if (genAns.outcome.kind === 'stream') {
      const cursor = host.read(genAns.outcome.stream);
      const events: string[] = [];
      for await (const item of cursor) {
        if (item.ok && typeof item.value.data.type === 'string') {
          events.push(item.value.data.type);
        }
      }
      expect(events).toEqual(['image_generation.completed']);
    }
    host.discard(genCall);

    // Scalar image edit sub-request returns exact { http, outcome } and records usage cleanly.
    const editCall = host.run(editOpEntry, {
      'http.headers': [],
      auth: { apiKey, user },
      requestedModel: 'gpt-image-2',
      payload: {
        images: [{ type: 'upload', file: { name: 'a.png', mediaType: 'image/png', bytes: new Uint8Array([9, 8]) } }],
        parameters: { prompt: 'brighten' },
      },
    }, { services: subServices });
    const editAns = await editCall;
    expect(Object.keys(editAns).sort()).toEqual(['http', 'outcome']);
    expect(editAns.outcome).toMatchObject({ kind: 'result', value: { data: [{ b64_json: 'ZWRpdA==' }] } });
    host.discard(editCall);

    host.close();
    await Promise.all(waitUntilWork);

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(2);
    expect(tokenCountsFromUsage(usageRows[0]!)).toEqual({ input: 10, output: 17 });
  });

  it('retains observed streaming image usage on later mid-stream error and renders onPanic SSE frame on live stream panic', async () => {
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_images_stream_err',
      userId: user.id,
      name: 'images-stream-err',
      key: 'sk-images-stream-err',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: null,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);
    await repo.upstreams.insert({
      upstream: makeUpstreamRecord('up-img-err', 'https://images-err.test'),
      modelsWrite: {
        models: [{
          model: {
            id: 'gpt-image-2',
            upstreamModelId: 'gpt-image-2-up',
            limits: {},
            kind: 'image',
            endpoints: { openaiImagesGenerations: {} },
            opaqueBlobCompatibilityScope: { bindToUpstream: true },
            enabledFlags: [],
          },
          source: 'manual',
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let streamMode: 'usage-then-error' | 'panic' = 'usage-then-error';
    const upSpace = upstreamOperationFacts<'openaiImagesGenerations'>();
    const stubPlugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: flagDefaultsForKind('custom'),
      getModels: async () => [],
      pipelines: {
        openaiImagesGenerations: upSpace.compose('stub-img-stream', {
          entry: upstreamEntrySlots<'openaiImagesGenerations'>(),
          exit: upstreamExitSlots<'openaiImagesGenerations'>(),
          stages: [],
          ending: upSpace.defineStage({
            name: 'stub-img-stream-ending',
            request: { needs: upstreamEntrySlots<'openaiImagesGenerations'>() },
            return: { provides: upstreamExitSlots<'openaiImagesGenerations'>() },
            execute: async (_facts, scope) => {
              const stream = scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
                if (streamMode === 'usage-then-error') {
                  yield {
                    ok: true,
                    value: {
                      eventName: 'image_generation.partial_image',
                      data: { type: 'image_generation.partial_image', usage: { input_tokens: 9, output_tokens: 14 } },
                    },
                  };
                  yield {
                    ok: false,
                    error: {
                      kind: 'protocol' as const,
                      cause: new Error('upstream image wire failure'),
                      event: { type: 'error', error: { code: 'image_failed', message: 'generation failed' } },
                      eventName: 'error',
                    },
                  };
                  return;
                }
                yield {
                  ok: true,
                  value: { data: { type: 'image_generation.partial_image', partial_image_index: 0 } },
                };
                throw new Error('live image encode panic');
              });
              return {
                http: { status: 200, headers: [['content-type', 'text/event-stream']], body: null, startedAt: performance.now() },
                outcome: { kind: 'stream', stream },
              };
            },
          }),
        }),
      },
    };

    const plugins = { custom: stubPlugin } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
    const entry = wrapHttpHandlerAsEntry(createOpenAIImagesGenerationsHttpPipeline(plugins));
    const background: Promise<unknown>[] = [];
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      fetcher: async () => async () => new Response('unused'),
      unwrappedFetcher: async () => async () => new Response('unused'),
    });
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/images/generations', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiImagesGenerations.panicResponse,
      plugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => { background.push(work); },
      services,
    }));

    // 1. Observed usage before mid-stream error is retained while error frame is emitted.
    streamMode = 'usage-then-error';
    const errRes = await app.request('/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-2', prompt: 'fail', stream: true }),
    });
    expect(errRes.status).toBe(200);
    const errText = await errRes.text();
    expect(errText).toContain('event: error\ndata: {"type":"error","error":{"code":"image_failed","message":"generation failed"}}\n\n');
    await Promise.all(background.splice(0));
    const [usageRow] = await repo.usage.listAll();
    expect(tokenCountsFromUsage(usageRow!)).toEqual({ input: 9, output: 14 });

    // 2. Live mid-stream panic emits onPanic OpenAI error SSE frame and cleanly closes.
    streamMode = 'panic';
    const panicRes = await app.request('/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-2', prompt: 'boom', stream: true }),
    });
    expect(panicRes.status).toBe(200);
    const panicText = await panicRes.text();
    expect(panicText).toContain('live image encode panic');
    await Promise.all(background.splice(0));
  });

  it('converts malformed non-error JSON SSE events to internal OpenAI error frames and calls dump.failed', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const fetcher: Fetcher = async () => new Response(
      'data: {"type":123}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

    const { repo, apiKey, user, plugins, flush } = await setupImagesEnv(fetcher);
    const dumpApiKey: ApiKey = { ...apiKey, dumpRetentionSeconds: 3600 };
    const dump = openDumpAccumulator({
      apiKey: dumpApiKey,
      method: 'POST',
      path: '/v1/images/generations',
      headers: [],
      requestBody: new Uint8Array(0),
      repo,
    })!;
    const failedSpy = vi.spyOn(dump, 'failed');
    const errorSpy = vi.spyOn(dump, 'error');

    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      dump,
      fetcher: async () => fetcher,
      unwrappedFetcher: async () => fetcher,
    });
    const entry = wrapHttpHandlerAsEntry(createOpenAIImagesGenerationsHttpPipeline(plugins));
    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', dumpApiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/images/generations', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiImagesGenerations.panicResponse,
      plugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => { background.push(work); },
      services,
    }));

    const res = await app.request('/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-image-2', prompt: 'broken', stream: true }),
    });
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain('data: {"type":123}');
    const dataLine = bodyText.split('\n').find(line => line.startsWith('data: '));
    expect(dataLine).toBeDefined();
    expect(JSON.parse(dataLine!.slice('data: '.length))).toMatchObject({
      error: {
        type: 'internal_error',
        provider_specific_fields: expect.objectContaining({ stack: expect.any(String) }),
      },
    });
    expect(failedSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    await Promise.all(background.splice(0));
    await flush();
    const beforeWrite = stubs.stored.length;
    await dump.write({ status: 200, headers: [] });
    expect(stubs.stored[beforeWrite]?.record.meta.error).toMatchObject({ kind: 'failed' });
  });
});
