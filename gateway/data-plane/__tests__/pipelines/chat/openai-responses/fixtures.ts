import { Hono } from 'hono';

import { servePipelineHttp } from '../../../../src/hosts/http.ts';
import type {
  CompiledGatewayHttpRoute,
  GatewayServices,
} from '../../../../src/pipelines/common/index.ts';
import {
  makeTestCustomUpstreamConfig,
  makeTestUpstreamModel,
  withUpstreamHandlers,
  type TestPipelineEnv,
  type UpstreamHandlerMap,
} from '../../common/test-fixtures.ts';
import type { Repo } from '@floway-dev/gateway-repo';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import type { TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  err,
  ok,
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
import {
  openaiResponsesCompactionToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type HttpResponseHead,
  type OperationOk,
  type OperationResponse,
  type OperationStreamError,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export const seedUpstreamModel = async (
  repo: Repo,
  options: {
    readonly upstreamId?: string;
    readonly kind?: UpstreamKind;
    readonly config?: unknown;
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
    config: options.config ?? (kind === 'custom' ? makeTestCustomUpstreamConfig() : {}),
    state: {},
    optionOverrides: {},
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
  readonly onGenerate?: (
    args: {
      readonly upstreamId: string;
      readonly model: UpstreamModel;
      readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<GatewayServices>,
  ) => Promise<
    | {
      readonly head?: HttpResponseHead;
      readonly response:
        | { readonly kind: 'events'; readonly events: readonly Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] }
        | {
          readonly kind: 'generator';
          readonly create: (producer: { readonly signal: AbortSignal }) => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>;
        };
    }
    | {
      readonly head?: never;
      readonly response: { readonly kind: 'error'; readonly error: ProtocolOperationError<'openaiResponses'> };
    }
  >;
  readonly onCompact?: (args: {
    readonly upstreamId: string;
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly headers: HttpHeaders;
  }) => Promise<{
    readonly response: Result<OperationOk<OpenAIResponsesCompactionResultEx>, ProtocolOperationError<'openaiResponses'>>;
  }>;
  readonly onChatCompletions?: (args: {
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap['openaiChatCompletions']['request']['payload'];
  }) => Promise<readonly OpenAIChatCompletionsStreamEventEx[]>;
  readonly onImageGenerations?: (
    args: {
      readonly model: UpstreamModel;
      readonly payload: OpenAIImagesGenerationsPayload;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<GatewayServices>,
  ) => Promise<OperationResponse<'openaiImagesGenerations'>>;
  readonly onImageEdits?: (
    args: {
      readonly model: UpstreamModel;
      readonly payload: OpenAIImagesEditsRequest;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<GatewayServices>,
  ) => Promise<OperationResponse<'openaiImagesEdits'>>;
  readonly onAlphaSearch?: (
    args: {
      readonly payload: OpenAIAlphaSearchPayload;
      readonly headers: HttpHeaders;
    },
    scope: StageScope<GatewayServices>,
  ) => Promise<OperationResponse<'alphaSearch'>>;
}

export const makeFunctionCallTurnEvents = (args: {
  readonly model: string;
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly usage?: OpenAIResponsesResultEx['usage'];
}): readonly OpenAIResponsesStreamEventEx[] => {
  const fnItem: OpenAIResponsesOutputItemEx = {
    type: 'function_call',
    id: args.itemId,
    call_id: args.callId,
    name: args.name,
    arguments: args.argumentsJson,
    status: 'completed',
  };
  const base: OpenAIResponsesResultEx = {
    id: 'resp_turn_1',
    object: 'response',
    model: args.model,
    status: 'in_progress',
    output: [],
    error: null,
    incomplete_details: null,
  };
  return [
    { type: 'response.created', sequence_number: 0, response: base },
    { type: 'response.in_progress', sequence_number: 1, response: base },
    {
      type: 'response.output_item.added',
      sequence_number: 2,
      output_index: 0,
      item: { ...fnItem, status: 'in_progress', arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      sequence_number: 3,
      item_id: args.itemId,
      output_index: 0,
      delta: args.argumentsJson,
    },
    {
      type: 'response.function_call_arguments.done',
      sequence_number: 4,
      item_id: args.itemId,
      output_index: 0,
      arguments: args.argumentsJson,
    },
    {
      type: 'response.output_item.done',
      sequence_number: 5,
      output_index: 0,
      item: fnItem,
    },
    {
      type: 'response.completed',
      sequence_number: 6,
      response: {
        ...base,
        status: 'completed',
        output: [fnItem],
        usage: args.usage ?? { input_tokens: 15, output_tokens: 6, total_tokens: 21 },
      },
    },
  ];
};

export const makeSimpleResponseEvents = (options: {
  readonly responseId?: string;
  readonly previousResponseId?: string | null;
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
    ...(options.previousResponseId !== undefined ? { previous_response_id: options.previousResponseId } : {}),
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

export const createStubResponsesHandlers = (handlers: StubResponsesHandlers = {}): UpstreamHandlerMap => {
  const kind = handlers.kind ?? 'custom';
  return {
    [kind]: {
      openaiResponses: async (req, scope) => {
        const dialStartedAt = performance.now();
        if (req.action === 'compact') {
          const compactResult = handlers.onCompact !== undefined
            ? await handlers.onCompact({
                upstreamId: req.upstream.id,
                model: req.model,
                payload: req.payload,
                headers: req['inbound.http.headers'],
              })
            : {
                response: operationOk(
                  { status: 200, headers: [['content-type', 'application/json']] },
                  {
                    id: 'resp_cmp_native_1',
                    object: 'response.compaction' as const,
                    created_at: 1_700_000_000,
                    output: [
                      { type: 'compaction' as const, id: 'cmp_1', encrypted_content: 'native_opaque_blob' },
                    ],
                    usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
                  },
                ),
              };
          if (!compactResult.response.ok) {
            return {
              'outbound.dialStartedAt': dialStartedAt,
              response: compactResult.response,
            };
          }
          const { head, body } = compactResult.response.value;
          const stream = createStream(scope, () =>
            (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
              for (const frame of openaiResponsesCompactionToEvents(body)) {
                yield ok(frame.event);
              }
            })());
          return {
            'outbound.dialStartedAt': dialStartedAt,
            response: operationOk(head, stream),
          };
        }

        if (handlers.onGenerate === undefined) {
          const events = makeSimpleResponseEvents({ model: req.model.id });
          const stream = createStream(scope, () => (async function* () {
            for (const event of events) yield ok(event);
          })());
          return {
            'outbound.dialStartedAt': dialStartedAt,
            response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
          };
        }
        const handled = await handlers.onGenerate({
          upstreamId: req.upstream.id,
          model: req.model,
          payload: req.payload,
          headers: req['inbound.http.headers'],
        }, scope);
        if (handled.response.kind === 'error') {
          return {
            'outbound.dialStartedAt': dialStartedAt,
            response: err(handled.response.error),
          };
        }
        const head: HttpResponseHead = handled.head ?? {
          status: 200,
          headers: [['content-type', 'text/event-stream']],
        };
        if (handled.response.kind === 'generator') {
          const create = handled.response.create;
          const stream = createStream(scope, producer => create(producer));
          return {
            'outbound.dialStartedAt': dialStartedAt,
            response: operationOk(head, stream),
          };
        }
        const items = handled.response.events;
        const stream = createStream(scope, () => (async function* () {
          for (const item of items) yield item;
        })());
        return {
          'outbound.dialStartedAt': dialStartedAt,
          response: operationOk(head, stream),
        };
      },
      openaiChatCompletions: async (req, scope) => {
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
          'outbound.dialStartedAt': performance.now(),
          response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
        };
      },
      openaiImagesGenerations: async (req, scope) => {
        if (handlers.onImageGenerations !== undefined) {
          return await handlers.onImageGenerations({
            model: req.model,
            payload: req.payload,
            headers: req['inbound.http.headers'],
          }, scope);
        }
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: TINY_PNG_B64 }],
          }),
        };
      },
      openaiImagesEdits: async (req, scope) => {
        if (handlers.onImageEdits !== undefined) {
          return await handlers.onImageEdits({
            model: req.model,
            payload: req.payload,
            headers: req['inbound.http.headers'],
          }, scope);
        }
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: TINY_PNG_B64 }],
          }),
        };
      },
      alphaSearch: async (req, scope) => {
        if (handlers.onAlphaSearch !== undefined) {
          return await handlers.onAlphaSearch({
            payload: req.payload,
            headers: req['inbound.http.headers'],
          }, scope);
        }
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, { kind: 'json', value: { output: '' } }),
        };
      },
    },
  };
};

export const withStubResponses = async <T>(
  handlers: StubResponsesHandlers,
  fn: () => T | Promise<T>,
): Promise<T> => await withUpstreamHandlers(createStubResponsesHandlers(handlers), fn);

export const mountHttpEntryApp = (
  compiled: CompiledGatewayHttpRoute,
  env: TestPipelineEnv<Repo>,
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
    c.set('clientSettings', env.services.auth.clientSettings);
    return await next();
  });
  app.post(path, c => servePipelineHttp(c, compiled));
  return app;
};

export const invokeHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  env: TestPipelineEnv<Repo>,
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
  const app = mountHttpEntryApp(compiled, env, { path, bg });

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
