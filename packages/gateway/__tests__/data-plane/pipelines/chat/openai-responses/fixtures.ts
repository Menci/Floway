import { Hono } from 'hono';

import {
  createOpenAIResponsesEntries,
  type OpenAIResponsesEntries,
} from '../../../../../src/data-plane/pipelines/chat/index.ts';
import { openaiResponsesPanicResponse } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/encode-http.ts';
import {
  servePipelineHttp,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { initBackgroundSchedulerResolver } from '../../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../../src/runtime/bindings.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { trackBackground } from '../../../../test-utils/background-tracker.ts';
import {
  makeTestUpstreamModel,
  makeTestUpstreamRegistration,
  withUpstreamRegistrations,
  type TestPipelineEnv,
} from '../../common/test-fixtures.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  service,
  type CompiledPipeline,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOperationError,
  type UpstreamOpMap,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const seedUpstreamModel = async (
  repo: InMemoryRepo,
  options: {
    readonly upstreamId?: string;
    readonly kind?: UpstreamKind;
    readonly model?: Partial<UpstreamModel>;
    readonly extraModels?: readonly Partial<UpstreamModel>[];
  } = {},
): Promise<{ readonly upstream: UpstreamRecord; readonly model: UpstreamModel }> => {
  const upstreamId = options.upstreamId ?? 'up_test_1';
  const kind = options.kind ?? 'custom';
  const now = '2026-01-01T00:00:00.000Z';
  const upstream: UpstreamRecord = {
    id: upstreamId,
    kind,
    name: 'Test Upstream',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    config: {},
    state: {},
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [{ id: 'direct_fetch' }],
    modelPrefix: null,
    hue: 210,
    createdAt: now,
    updatedAt: now,
  };
  const primaryModel = makeTestUpstreamModel({
    id: 'gpt-test',
    upstreamModelId: 'gpt-test-wire',
    endpoints: { openaiResponses: {} },
    ...options.model,
  });
  const allModels = [
    primaryModel,
    ...(options.extraModels ?? []).map(extra => makeTestUpstreamModel({ endpoints: { openaiResponses: {} }, ...extra })),
  ];
  await repo.upstreams.insertAtEnd({
    upstream,
    modelsWrite: {
      models: allModels.map(model => ({ model, source: 'auto' as const })),
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
  return { upstream, model: primaryModel };
};

export interface StubResponsesHandlers {
  readonly kind?: UpstreamKind;
  readonly onGenerate?: (args: {
    readonly upstreamId: string;
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesPayload;
    readonly headers: HttpHeaders;
  }) => Promise<{
    readonly head?: HttpResponseHead;
    readonly headResult?: Result<HttpResponseHead, HttpTransportFailure>;
    readonly response:
      | { readonly kind: 'events'; readonly events: readonly Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>[] }
      | { readonly kind: 'generator'; readonly create: () => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> }
      | { readonly kind: 'error'; readonly error: UpstreamOperationError<'openaiResponses'> };
  }>;
  readonly onCompact?: (args: {
    readonly upstreamId: string;
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesPayload;
    readonly headers: HttpHeaders;
  }) => Promise<{
    readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
    readonly response: Result<OpenAIResponsesCompactionResultEx, UpstreamOperationError<'openaiResponsesCompact'>>;
  }>;
  readonly onChatCompletions?: (args: {
    readonly model: UpstreamModel;
    readonly payload: UpstreamOpMap['openaiChatCompletions']['request']['payload'];
  }) => Promise<readonly OpenAIChatCompletionsStreamEventEx[]>;
  readonly onImageGenerations?: (
    args: {
      readonly model: UpstreamModel;
      readonly payload: OpenAIImagesGenerationsPayload;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<'openaiImagesGenerations'>>;
  readonly onImageEdits?: (
    args: {
      readonly model: UpstreamModel;
      readonly payload: OpenAIImagesEditsRequest;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<'openaiImagesEdits'>>;
  readonly onAlphaSearch?: (
    args: {
      readonly payload: OpenAIAlphaSearchPayload;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<UpstreamServices>,
  ) => Promise<UpstreamPipelineResponse<'alphaSearch'>>;
}

export const makeSimpleResponseEvents = (options: {
  readonly responseId?: string;
  readonly messageId?: string;
  readonly model?: string;
  readonly text?: string;
  readonly usage?: OpenAIResponsesResultEx['usage'];
  readonly extraOutput?: readonly OpenAIResponsesOutputItemEx[];
} = {}): readonly OpenAIResponsesStreamEventEx[] => {
  const responseId = options.responseId ?? 'resp_upstream_1';
  const messageId = options.messageId ?? 'msg_1';
  const model = options.model ?? 'gpt-test';
  const text = options.text ?? 'Hello from Responses!';
  const usage = options.usage ?? { input_tokens: 12, output_tokens: 5, total_tokens: 17 };
  const msgItem: OpenAIResponsesOutputItemEx = {
    type: 'message',
    id: messageId,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const output: OpenAIResponsesOutputItemEx[] = [msgItem, ...(options.extraOutput ?? [])];
  const baseResponse: OpenAIResponsesResultEx = {
    id: responseId,
    object: 'response',
    model,
    status: 'in_progress',
    output: [],
    error: null,
    incomplete_details: null,
  };
  return [
    { type: 'response.created', sequence_number: 0, response: baseResponse },
    { type: 'response.in_progress', sequence_number: 1, response: baseResponse },
    {
      type: 'response.output_item.added',
      sequence_number: 2,
      output_index: 0,
      item: { ...msgItem, status: 'in_progress', content: [] },
    },
    {
      type: 'response.content_part.added',
      sequence_number: 3,
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      sequence_number: 4,
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: 'response.output_text.done',
      sequence_number: 5,
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: 'response.content_part.done',
      sequence_number: 6,
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] },
    },
    {
      type: 'response.output_item.done',
      sequence_number: 7,
      output_index: 0,
      item: msgItem,
    },
    {
      type: 'response.completed',
      sequence_number: 8,
      response: {
        ...baseResponse,
        status: 'completed',
        output,
        usage,
      },
    },
  ];
};

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export const createStubResponsesRegistration = (handlers: StubResponsesHandlers = {}): UpstreamRegistration => {
  const kind = handlers.kind ?? 'custom';

  const genPipeline = compose({
    name: `test-upstream:${kind}:openaiResponses`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:openaiResponses`,
        request: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModel>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
          'inbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'openaiResponses'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'openaiResponses'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async (req, scope) => {
          const dialStartedAt = performance.now();
          if (handlers.onGenerate === undefined) {
            const events = makeSimpleResponseEvents({ model: req.model.id });
            const stream = createStream(scope, () => (async function* () {
              for (const event of events) yield ok(event);
            })());
            return {
              'outbound.http.dialStartedAt': dialStartedAt,
              'outbound.http.head': ok({ status: 200, headers: [['content-type', 'text/event-stream']] }),
              response: carryResources(ok(stream), stream),
            };
          }
          const handled = await handlers.onGenerate({
            upstreamId: req.upstream.id,
            model: req.model,
            payload: req.payload,
            headers: req['inbound.http.headers'],
          });
          const headResult: Result<HttpResponseHead, HttpTransportFailure> = handled.headResult
            ?? ok(handled.head ?? {
              status: 200,
              headers: [['content-type', 'text/event-stream']],
            });
          if (handled.response.kind === 'error') {
            return {
              'outbound.http.dialStartedAt': dialStartedAt,
              'outbound.http.head': headResult,
              response: err(handled.response.error),
            };
          }
          if (handled.response.kind === 'generator') {
            const create = handled.response.create;
            const stream = createStream(scope, () => create());
            return {
              'outbound.http.dialStartedAt': dialStartedAt,
              'outbound.http.head': headResult,
              response: carryResources(ok(stream), stream),
            };
          }
          const items = handled.response.events;
          const stream = createStream(scope, () => (async function* () {
            for (const item of items) yield item;
          })());
          return {
            'outbound.http.dialStartedAt': dialStartedAt,
            'outbound.http.head': headResult,
            response: carryResources(ok(stream), stream),
          };
        },
      }),
    ],
  });

  const compactPipeline = compose({
    name: `test-upstream:${kind}:openaiResponsesCompact`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesCompact],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:openaiResponsesCompact`,
        request: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModel>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
          'inbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'openaiResponsesCompact'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'openaiResponsesCompact'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async req => {
          const dialStartedAt = performance.now();
          if (handlers.onCompact !== undefined) {
            const result = await handlers.onCompact({
              upstreamId: req.upstream.id,
              model: req.model,
              payload: req.payload,
              headers: req['inbound.http.headers'],
            });
            return { 'outbound.http.dialStartedAt': dialStartedAt, ...result };
          }
          const result: OpenAIResponsesCompactionResultEx = {
            id: 'resp_cmp_native_1',
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output: [
              { type: 'compaction', id: 'cmp_1', encrypted_content: 'native_opaque_blob' },
            ],
            usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
          };
          return {
            'outbound.http.dialStartedAt': dialStartedAt,
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok(result),
          };
        },
      }),
    ],
  });

  const chatCompletionsPipeline = compose({
    name: `test-upstream:${kind}:openaiChatCompletions`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:openaiChatCompletions`,
        request: {
          model: required<UpstreamModel>(),
          payload: required<UpstreamOpMap['openaiChatCompletions']['request']['payload']>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'openaiChatCompletions'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'openaiChatCompletions'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async (req, scope) => {
          const chunks: readonly OpenAIChatCompletionsStreamEventEx[] = handlers.onChatCompletions !== undefined
            ? await handlers.onChatCompletions({ model: req.model, payload: req.payload })
            : [
                {
                  id: 'chatcmpl_1',
                  object: 'chat.completion.chunk',
                  created: 1_700_000_000,
                  model: req.model.id,
                  choices: [{ index: 0, delta: { role: 'assistant', content: 'Translated reply' }, finish_reason: null }],
                },
                {
                  id: 'chatcmpl_1',
                  object: 'chat.completion.chunk',
                  created: 1_700_000_000,
                  model: req.model.id,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
                },
              ];
          const stream = createStream(scope, () => (async function* () {
            for (const chunk of chunks) yield ok(chunk);
          })());
          return {
            'outbound.http.dialStartedAt': performance.now(),
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'text/event-stream']] }),
            response: carryResources(ok(stream), stream),
          };
        },
      }),
    ],
  });

  const imageGenerationsPipeline = compose({
    name: `test-upstream:${kind}:openaiImagesGenerations`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:openaiImagesGenerations`,
        services: service<UpstreamServices>(),
        request: {
          model: required<UpstreamModel>(),
          payload: required<OpenAIImagesGenerationsPayload>(),
          'inbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'openaiImagesGenerations'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'openaiImagesGenerations'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async (req, scope) => {
          if (handlers.onImageGenerations !== undefined) {
            return await handlers.onImageGenerations({
              model: req.model,
              payload: req.payload,
              headers: req['inbound.http.headers'],
            }, scope);
          }
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({
              created: 1_700_000_000,
              data: [{ b64_json: TINY_PNG_B64 }],
            }),
          };
        },
      }),
    ],
  });

  const imageEditsPipeline = compose({
    name: `test-upstream:${kind}:openaiImagesEdits`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:openaiImagesEdits`,
        services: service<UpstreamServices>(),
        request: {
          model: required<UpstreamModel>(),
          payload: required<OpenAIImagesEditsRequest>(),
          'inbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'openaiImagesEdits'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'openaiImagesEdits'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async (req, scope) => {
          if (handlers.onImageEdits !== undefined) {
            return await handlers.onImageEdits({
              model: req.model,
              payload: req.payload,
              headers: req['inbound.http.headers'],
            }, scope);
          }
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({
              created: 1_700_000_000,
              data: [{ b64_json: TINY_PNG_B64 }],
            }),
          };
        },
      }),
    ],
  });

  const alphaSearchPipeline = compose({
    name: `test-upstream:${kind}:alphaSearch`,
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      defineTerminal({
        name: `test-upstream:${kind}:alphaSearch`,
        services: service<UpstreamServices>(),
        request: {
          payload: required<OpenAIAlphaSearchPayload>(),
          'inbound.http.headers': required<HttpHeaders>(),
        },
        response: {
          response: required<UpstreamPipelineResponse<'alphaSearch'>['response']>(),
          'outbound.http.head': required<UpstreamPipelineResponse<'alphaSearch'>['outbound.http.head']>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        execute: async (req, scope) => {
          if (handlers.onAlphaSearch !== undefined) {
            return await handlers.onAlphaSearch({
              payload: req.payload,
              headers: req['inbound.http.headers'],
            }, scope);
          }
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({ kind: 'json', value: { output: '' } }),
          };
        },
      }),
    ],
  });

  return makeTestUpstreamRegistration(kind, {
    openaiResponses: genPipeline,
    openaiResponsesCompact: compactPipeline,
    openaiChatCompletions: chatCompletionsPipeline,
    openaiImagesGenerations: imageGenerationsPipeline,
    openaiImagesEdits: imageEditsPipeline,
    alphaSearch: alphaSearchPipeline,
  });
};

export const buildTestResponsesEntries = (
  registrations: readonly UpstreamRegistration[] = [createStubResponsesRegistration()],
): OpenAIResponsesEntries =>
  withUpstreamRegistrations(registrations, () => createOpenAIResponsesEntries());

export const mountHttpEntryApp = (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  env: TestPipelineEnv,
  options: {
    readonly path?: string;
    readonly bg: Promise<unknown>[];
  },
): Hono<{ Variables: AuthVars }> => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initExternalResourceFetcher(env.services.externalResourceFetcher);
  initBackgroundSchedulerResolver(_c => p => { options.bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const path = options.path ?? '/v1/responses';
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', env.services.auth.apiKey);
    c.set('user', env.services.auth.user);
    return await next();
  });
  app.post(path, c => servePipelineHttp(c, {
    entry,
    panicResponse: openaiResponsesPanicResponse,
  }));
  return app;
};

export const invokeHttpEntry = async (
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  env: TestPipelineEnv,
  options: {
    readonly path?: string;
    readonly body: unknown;
    readonly rawBody?: string;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly response: Response;
  readonly bodyText: string;
  readonly bg: Promise<unknown>[];
}> => {
  const bg: Promise<unknown>[] = [];
  const path = options.path ?? '/v1/responses';
  const app = mountHttpEntryApp(entry, env, { path, bg });

  try {
    const raw = options.rawBody ?? JSON.stringify(options.body);
    const request = new Request(`https://gateway.test${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...options.headers,
      },
      body: raw,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const response = await app.fetch(request);
    const bodyText = await response.text();
    await Promise.all(bg);
    return { response, bodyText, bg };
  } finally {
    initBackgroundSchedulerResolver(_c => trackBackground);
  }
};

export const parseSseEvents = (text: string): readonly { readonly event?: string; readonly data: string }[] => {
  const frames: { readonly event?: string; readonly data: string }[] = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0 || trimmed.startsWith(':')) continue;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      frames.push({ ...(eventName !== undefined ? { event: eventName } : {}), data: dataLines.join('\n') });
    }
  }
  return frames;
};
