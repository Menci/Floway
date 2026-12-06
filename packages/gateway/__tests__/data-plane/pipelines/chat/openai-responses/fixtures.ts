import { Hono } from 'hono';

import {
  CHAT_BODY_ENTRY,
  CHAT_BODY_EXIT,
  defineChatOpFacts,
  type ChatPeerBodies,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import {
  createOpenAIResponsesEntries,
  openaiResponsesPanicResponse,
  type HostedToolsSubRequestEntries,
  type OpenAIResponsesEntries,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/index.ts';
import {
  defineGatewayOpFacts,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../../src/data-plane/pipelines/common/http-host.ts';
import {
  createGatewayServices,
  type CreateGatewayServicesOptions,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import {
  makeTestUpstreamModel,
  makeTestUpstreamSnapshot,
  type TestPipelineEnv,
} from '../../common/test-fixtures.ts';
import {
  compile,
  createHostScope,
  ok,
  required,
  type CompiledPipeline,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  OPTIONAL_FLAG_IDS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type FlagDefaults,
  type HttpResponseFact,
  type OpenAIImagesEditsRequest,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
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
  const snapshot = makeTestUpstreamSnapshot({
    id: upstreamId,
    kind,
    proxyFallbackList: [{ id: 'direct_fetch' }],
  });
  const now = '2026-01-01T00:00:00.000Z';
  const upstream: UpstreamRecord = {
    ...snapshot,
    disabledPublicModelIds: [...snapshot.disabledPublicModelIds],
    proxyFallbackList: [...snapshot.proxyFallbackList],
    state: {},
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
    readonly services: { readonly fetcher: GatewayServices['fetcher'] };
  }) => Promise<{
    readonly http?: HttpResponseFact | null;
    readonly outcome:
      | { readonly kind: 'events'; readonly events: readonly Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>[] }
      | { readonly kind: 'generator'; readonly create: () => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> }
      | { readonly kind: 'error'; readonly error: Extract<UpstreamOutcome<'openaiResponses'>, { kind: 'error' }>['error'] };
  }>;
  readonly onCompact?: (args: {
    readonly upstreamId: string;
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesCompactPayload;
    readonly headers: HttpHeaders;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiResponsesCompact'>;
  }>;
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

export const createStubResponsesPlugin = (handlers: StubResponsesHandlers = {}): UpstreamPlugin => {
  const kind = handlers.kind ?? 'custom';
  const genSpace = defineUpstreamOpFacts<'openaiResponses'>();
  const compactSpace = defineUpstreamOpFacts<'openaiResponsesCompact'>();

  const genPipeline = genSpace.compose(`test-plugin:${kind}:openaiResponses`, {
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    stages: [],
    tail: genSpace.defineStage({
      name: `test-plugin:${kind}:openaiResponses`,
      needs: {
        upstream: required,
        model: required,
        payload: required,
        'http.headers': required,
      },
      returns: UPSTREAM_PIPELINE_EXIT,
      execute: async (facts, scope) => {
        // Trigger capture fetch so inference dial hook stamps TTFT start when configured.
        await (await scope.services.fetcher(facts.upstream, { capture: true })('https://upstream.test/v1/responses', { method: 'POST' })).text();
        if (handlers.onGenerate === undefined) {
          const events = makeSimpleResponseEvents({ model: facts.model.id });
          const stream = scope.createStream(() => (async function* () {
            for (const event of events) yield ok(event);
          })());
          return {
            http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] },
            outcome: { kind: 'stream', stream },
          };
        }
        const handled = await handlers.onGenerate({
          upstreamId: facts.upstream.id,
          model: facts.model,
          payload: facts.payload,
          headers: facts['http.headers'],
          services: { fetcher: scope.services.fetcher },
        });
        const http = handled.http ?? { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] };
        if (handled.outcome.kind === 'error') {
          return { http, outcome: { kind: 'error', error: handled.outcome.error } };
        }
        if (handled.outcome.kind === 'generator') {
          const create = handled.outcome.create;
          const stream = scope.createStream(() => create());
          return { http, outcome: { kind: 'stream', stream } };
        }
        const items = handled.outcome.events;
        const stream = scope.createStream(() => (async function* () {
          for (const item of items) yield item;
        })());
        return { http, outcome: { kind: 'stream', stream } };
      },
    }),
  });

  const compactPipeline = compactSpace.compose(`test-plugin:${kind}:openaiResponsesCompact`, {
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    stages: [],
    tail: compactSpace.defineStage({
      name: `test-plugin:${kind}:openaiResponsesCompact`,
      needs: {
        upstream: required,
        model: required,
        payload: required,
        'http.headers': required,
      },
      returns: UPSTREAM_PIPELINE_EXIT,
      execute: async (facts, scope) => {
        await (await scope.services.fetcher(facts.upstream, { capture: true })('https://upstream.test/v1/responses/compact', { method: 'POST' })).text();
        if (handlers.onCompact !== undefined) {
          return await handlers.onCompact({
            upstreamId: facts.upstream.id,
            model: facts.model,
            payload: facts.payload,
            headers: facts['http.headers'],
          });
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
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: { kind: 'result', value: result },
        };
      },
    }),
  });

  const defaultFlags = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;

  return {
    kind,
    defaultFlags,
    pipelines: {
      openaiResponses: genPipeline,
      openaiResponsesCompact: compactPipeline,
    },
    getModels: async () => [],
    runScheduledTask: async () => {},
  };
};

export interface StubPeerBodiesHandlers {
  readonly chatCompletionsEvents?: (args: {
    readonly model: UpstreamModel;
    readonly payload: unknown;
  }) => Promise<readonly Record<string, unknown>[]>;
}

export const createStubPeerBodies = (
  handlers: StubPeerBodiesHandlers = {},
): Omit<ChatPeerBodies, 'openaiResponses'> => {
  const anthropicSpace = defineChatOpFacts<'anthropicMessages'>();
  const geminiSpace = defineChatOpFacts<'geminiGenerateContent'>();
  const chatSpace = defineChatOpFacts<'openaiChatCompletions'>();

  const anthropicPipeline = anthropicSpace.compose('test-peer:anthropicMessages', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [],
    tail: anthropicSpace.defineStage({
      name: 'test-peer:anthropicMessages',
      needs: CHAT_BODY_ENTRY,
      returns: CHAT_BODY_EXIT,
      execute: async () => ({
        http: null,
        outcome: {
          kind: 'error',
          error: { source: 'local', status: 501, headers: [], body: null },
        },
      }),
    }),
  });

  const geminiPipeline = geminiSpace.compose('test-peer:geminiGenerateContent', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [],
    tail: geminiSpace.defineStage({
      name: 'test-peer:geminiGenerateContent',
      needs: CHAT_BODY_ENTRY,
      returns: CHAT_BODY_EXIT,
      execute: async () => ({
        http: null,
        outcome: {
          kind: 'error',
          error: { source: 'local', status: 501, headers: [], body: null },
        },
      }),
    }),
  });

  const chatPipeline = chatSpace.compose('test-peer:openaiChatCompletions', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [],
    tail: chatSpace.defineStage({
      name: 'test-peer:openaiChatCompletions',
      needs: CHAT_BODY_ENTRY,
      returns: CHAT_BODY_EXIT,
      execute: async (facts, scope) => {
        const chunks = handlers.chatCompletionsEvents !== undefined
          ? await handlers.chatCompletionsEvents({ model: facts.model, payload: facts.payload })
          : [
              {
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 1_700_000_000,
                model: facts.model.id,
                choices: [{ index: 0, delta: { role: 'assistant', content: 'Translated reply' }, finish_reason: null }],
              },
              {
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 1_700_000_000,
                model: facts.model.id,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
              },
            ];
        const stream = scope.createStream(() => (async function* () {
          for (const chunk of chunks) {
            yield ok(chunk as unknown as OpenAIChatCompletionsStreamEventEx);
          }
        })());
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/event-stream']] },
          outcome: { kind: 'stream', stream },
        };
      },
    }),
  });

  return {
    anthropicMessages: () => anthropicPipeline,
    geminiGenerateContent: () => geminiPipeline,
    openaiChatCompletions: () => chatPipeline,
  };
};

export interface StubSubRequestHandlers {
  readonly onImageGenerations?: (
    facts: { 'http.headers': HttpHeaders; modelId: string; payload: OpenAIImagesGenerationsPayload },
    services: GatewayServices,
  ) => Promise<{ http: HttpResponseFact | null; outcome: UpstreamOutcome<'openaiImagesGenerations'> }>;
  readonly onImageEdits?: (
    facts: { 'http.headers': HttpHeaders; modelId: string; payload: OpenAIImagesEditsRequest },
    services: GatewayServices,
  ) => Promise<{ http: HttpResponseFact | null; outcome: UpstreamOutcome<'openaiImagesEdits'> }>;
  readonly onAlphaSearch?: (
    facts: { 'http.headers': HttpHeaders; payload: Record<string, unknown> },
    services: GatewayServices,
  ) => Promise<{ http: HttpResponseFact | null; outcome: UpstreamOutcome<'alphaSearch'> }>;
}

export const createStubSubRequests = (handlers: StubSubRequestHandlers = {}): HostedToolsSubRequestEntries => {
  const imgGenSpace = defineGatewayOpFacts<'openaiImagesGenerations'>();
  const imgEditSpace = defineGatewayOpFacts<'openaiImagesEdits'>();
  const alphaSpace = defineGatewayOpFacts<'alphaSearch'>();

  const imageGenerations: HostedToolsSubRequestEntries['imageGenerations'] = compile(imgGenSpace.compose('test-subreq:imageGenerations', {
    entry: { 'http.headers': required, modelId: required, payload: required },
    exit: { http: required, outcome: required },
    stages: [],
    tail: imgGenSpace.defineStage({
      name: 'test-subreq:imageGenerations',
      needs: { 'http.headers': required, modelId: required, payload: required },
      returns: { http: required, outcome: required },
      execute: async (facts, scope) => {
        if (handlers.onImageGenerations !== undefined) {
          return await handlers.onImageGenerations(facts, scope.services);
        }
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: {
            kind: 'result',
            value: {
              created: 1_700_000_000,
              data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
            },
          },
        };
      },
    }),
  }));

  const imageEdits: HostedToolsSubRequestEntries['imageEdits'] = compile(imgEditSpace.compose('test-subreq:imageEdits', {
    entry: { 'http.headers': required, modelId: required, payload: required },
    exit: { http: required, outcome: required },
    stages: [],
    tail: imgEditSpace.defineStage({
      name: 'test-subreq:imageEdits',
      needs: { 'http.headers': required, modelId: required, payload: required },
      returns: { http: required, outcome: required },
      execute: async (facts, scope) => {
        if (handlers.onImageEdits !== undefined) {
          return await handlers.onImageEdits(facts, scope.services);
        }
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: {
            kind: 'result',
            value: {
              created: 1_700_000_000,
              data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
            },
          },
        };
      },
    }),
  }));

  const alphaSearch: HostedToolsSubRequestEntries['alphaSearch'] = compile(alphaSpace.compose('test-subreq:alphaSearch', {
    entry: { 'http.headers': required, payload: required },
    exit: { http: required, outcome: required },
    stages: [],
    tail: alphaSpace.defineStage({
      name: 'test-subreq:alphaSearch',
      needs: { 'http.headers': required, payload: required },
      returns: { http: required, outcome: required },
      execute: async (facts, scope) => {
        if (handlers.onAlphaSearch !== undefined) {
          return await handlers.onAlphaSearch(facts, scope.services);
        }
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: {
            kind: 'result',
            value: encodeJsonBody({ output: '' }),
          },
        };
      },
    }),
  }));

  return { imageGenerations, imageEdits, alphaSearch };
};

export const buildTestResponsesEntries = (options: {
  readonly plugins?: readonly UpstreamPlugin[];
  readonly peerBodies?: Omit<ChatPeerBodies, 'openaiResponses'>;
  readonly subRequests?: HostedToolsSubRequestEntries;
} = {}): OpenAIResponsesEntries => createOpenAIResponsesEntries({
  plugins: options.plugins ?? [createStubResponsesPlugin()],
  peerBodies: options.peerBodies ?? createStubPeerBodies(),
  subRequests: options.subRequests ?? createStubSubRequests(),
});

export const invokeHttpEntry = async (
  entry: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>,
  env: TestPipelineEnv,
  options: {
    readonly path?: string;
    readonly body: unknown;
    readonly rawBody?: string;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly serviceOverrides?: Partial<CreateGatewayServicesOptions>;
  },
): Promise<{
  readonly response: Response;
  readonly bodyText: string;
  readonly bg: Promise<unknown>[];
}> => {
  const bg: Promise<unknown>[] = [];
  const path = options.path ?? '/v1/responses';
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', env.services.auth.apiKey);
    c.set('user', env.services.auth.user);
    return await next();
  });
  app.post(path, c => servePipelineHttp(c, {
    entry,
    resolveBindings: () => env.bindings,
    waitUntil: () => p => { bg.push(p); },
    panicResponse: openaiResponsesPanicResponse,
    ...(options.signal !== undefined ? { signal: () => options.signal! } : {}),
    serviceOverrides: () => ({
      fetcherOverrides: { runDirectFetch: async () => new Response('ok') },
      externalResourceFetcher: env.services.externalResourceFetcher,
      localWebSearch: env.services.localWebSearch,
      ...options.serviceOverrides,
    }),
  }));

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
};

export { createGatewayServices };

export const parseSseEvents = (text: string): readonly { readonly event?: string; readonly data: string }[] => {
  const frames: { readonly event?: string; readonly data: string }[] = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0 || trimmed.startsWith(':')) continue;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
    }
    if (dataLines.length > 0) {
      frames.push({
        ...(eventName !== undefined ? { event: eventName } : {}),
        data: dataLines.join('\n'),
      });
    }
  }
  return frames;
};

export const runWithHost = async <I, O>(
  entry: CompiledPipeline<I, O, GatewayServices>,
  facts: I,
  services: GatewayServices,
): Promise<{ readonly answer: O; readonly bg: Promise<unknown>[]; readonly cleanup: () => void }> => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
  });
  const call = host.run(entry, facts, { services });
  const answer = await call;
  return {
    answer,
    bg,
    cleanup: () => {
      host.cancel(call);
      host.close();
    },
  };
};
