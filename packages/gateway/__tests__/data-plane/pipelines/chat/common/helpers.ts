import { createAnthropicMessagesBody } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createAnthropicMessagesEgress } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/egress.ts';
import { createAnthropicMessagesHttp } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/http.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatEgressEntrySlots,
  chatEgressExitSlots,
  chatFactsFor,
  type ChatBodyPipeline,
  type ChatBodyTargets,
  type ChatEgressPipeline,
  type ChatSearchSubRequestEntries,
  type LocalWebSearchRequest,
  type LocalWebSearchResult,
  type LocalWebSearchSubRequestEntry,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentBody } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentEgress } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/egress.ts';
import { createGeminiGenerateContentHttp } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/http.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsEgress } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/egress.ts';
import { createOpenAIChatCompletionsHttp } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/http.ts';
import { operationTargetsFor } from '../../../../../src/data-plane/pipelines/common/lib/plugins.ts';
import type { GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UsageRecord } from '../../../../../src/repo/types.ts';
import type { InMemoryRepo } from '../../../../repo/memory.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type ManagedStream,
  type Result,
  type RootHostScope,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDelta,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import { stubUpstreamModel } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type ChatTargetApi,
  type FlagId,
  type ProtocolStreamError,
  type UpstreamKind,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export const jsonBytes = (value: unknown): Uint8Array => utf8Encoder.encode(JSON.stringify(value));

export const readBodyText = async (
  host: RootHostScope,
  body: HttpResponseFact['body'],
): Promise<string> => {
  if (body === null) return '';
  if (body instanceof Uint8Array) return utf8Decoder.decode(body);
  const chunks: Uint8Array[] = [];
  for await (const item of host.read(body)) {
    if (!item.ok) throw new Error(`HTTP body stream failed: ${item.error.kind}`);
    chunks.push(item.value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(merged);
};

export const readStreamResults = async <T, E>(
  host: RootHostScope,
  stream: ManagedStream<T, E>,
): Promise<Result<T, E>[]> => {
  const items: Result<T, E>[] = [];
  for await (const item of host.read(stream)) {
    items.push(item);
  }
  return items;
};

export const streamFromItems = <T>(
  scope: Pick<StageScope<UpstreamServices>, 'createStream'>,
  items: readonly Result<T, ProtocolStreamError>[],
): ManagedStream<T, ProtocolStreamError> => scope.createStream(async function* () {
  for (const item of items) yield item;
});

export interface MockProviderHandlerContext<Op extends ChatTargetApi> {
  readonly headers: HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly payload: UpstreamPayload<Op>;
  readonly scope: StageScope<UpstreamServices>;
}

export type MockProviderHandler<Op extends ChatTargetApi> = (
  context: MockProviderHandlerContext<Op>,
) => Promise<{
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly usageModelKey?: string;
}>;

export const createMockUpstreamPipeline = <Op extends ChatTargetApi>(
  operation: Op,
  handler: MockProviderHandler<Op>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = upstreamFactsFor<Op>();
  const terminal = space.defineStage({
    name: `mock.${operation}`,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: (facts, scope) => handler({
      headers: facts['http.headers'],
      upstream: facts.upstream,
      model: facts.model,
      payload: facts.payload,
      scope,
    }),
  });

  return space.compose(`mock.plugin.${operation}`, {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<Op>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: terminal,
  });
};

export const createMockUpstreamPlugin = (
  kind: UpstreamKind,
  pipelines: UpstreamPlugin['pipelines'],
): UpstreamPlugin => ({
  kind,
  defaultFlags: emptyFlagDefaults,
  getModels: async () => [],
  runScheduledTask: async () => {},
  pipelines,
});

export const usageMetric = (record: UsageRecord | undefined, metric: string): number | undefined => {
  const entry = record?.metrics.find(m => m.metric === metric);
  return entry === undefined ? undefined : Number(entry.quantity);
};

export const createStubChatBody = <Op extends ChatTargetApi>(op: Op): ChatBodyPipeline<Op> => {
  const space = chatFactsFor<Op>();
  const ending = space.defineStage({
    name: `stub.${op}.body`,
    request: { needs: chatBodyEntrySlots<Op>() },
    return: { provides: chatBodyExitSlots<Op>() },
    async execute() {
      return {
        http: httpHead(501),
        outcome: { kind: 'error', source: 'local', error: { error: { message: `Stub ${op} body` } } },
      };
    },
  });
  return space.compose(`stub.${op}.body`, {
    entry: chatBodyEntrySlots<Op>(),
    exit: chatBodyExitSlots<Op>(),
    stages: [],
    ending,
  });
};

export const createStubResponsesBody = (): ChatBodyPipeline<'openaiResponses'> =>
  createStubChatBody('openaiResponses');

export const createMockLocalWebSearchEntry = (
  handler: (
    request: LocalWebSearchRequest,
    services: Readonly<GatewayServices>,
    signal: AbortSignal,
  ) => Promise<LocalWebSearchResult>,
): LocalWebSearchSubRequestEntry => {
  const space = defineFacts<
    { 'http.headers': HttpHeaders; 'serve.startedAt': number; webSearch: LocalWebSearchRequest },
    { http: HttpResponseFact | null; webSearch: LocalWebSearchResult },
    GatewayServices
  >();
  const ending = space.defineStage({
    name: 'mock.local-web-search',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        webSearch: required<LocalWebSearchRequest>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        webSearch: required<LocalWebSearchResult>(),
      },
    },
    async execute(facts, scope) {
      return {
        http: null,
        webSearch: await handler(facts.webSearch, scope.services, scope.signal),
      };
    },
  });
  return asEntry(space.compose('mock.local-web-search.entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      webSearch: required<LocalWebSearchRequest>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      webSearch: required<LocalWebSearchResult>(),
    },
    stages: [],
    ending,
  }));
};

export const anthropicTextEvents = (
  model: string,
  text: string,
  options?: {
    readonly id?: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly thinking?: string;
  },
): AnthropicMessagesStreamEventEx[] => {
  const startUsage = createAnthropicMessagesUsage(options?.inputTokens ?? 10, 0);
  const deltaUsage = {
    ...toAnthropicMessagesUsageDelta(createAnthropicMessagesUsage(0, options?.outputTokens ?? 5)),
    input_tokens: null,
  };
  const events: AnthropicMessagesStreamEventEx[] = [
    {
      type: 'message_start',
      message: {
        id: options?.id ?? 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_details: null,
        container: null,
        diagnostics: null,
        stop_sequence: null,
        usage: startUsage,
      },
    },
  ];
  let index = 0;
  if (options?.thinking !== undefined) {
    events.push(
      { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: options.thinking } },
      { type: 'content_block_stop', index },
    );
    index += 1;
  }
  events.push(
    { type: 'content_block_start', index, content_block: { type: 'text', text: '', citations: null } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index },
    {
      type: 'message_delta',
      delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null },
      usage: deltaUsage,
    },
    { type: 'message_stop' },
  );
  return events;
};

export const seedChatModel = async (
  repo: InMemoryRepo,
  options: {
    readonly upstreamId: string;
    readonly kind?: UpstreamKind;
    readonly modelId?: string;
    readonly upstreamModelId?: string;
    readonly endpoints: ModelEndpoints;
    readonly enabledFlags?: readonly FlagId[];
    readonly sortOrder?: number;
  },
): Promise<void> => {
  const model = stubUpstreamModel({
    id: options.modelId ?? 'test-model',
    upstreamModelId: options.upstreamModelId ?? options.modelId ?? 'test-model',
    endpoints: options.endpoints,
    enabledFlags: new Set(options.enabledFlags ?? []),
  });
  const existingUpstream = await repo.upstreams.getById(options.upstreamId);
  if (existingUpstream === null) {
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({
        id: options.upstreamId,
        name: options.upstreamId,
        sortOrder: options.sortOrder ?? 0,
      }),
      modelsWrite: {
        models: [{ source: 'manual', model }],
        cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
      },
    });
    return;
  }
  const existingModels = await repo.upstreamModels.listByUpstream(options.upstreamId);
  await repo.upstreams.replace({
    previous: existingUpstream,
    upstream: existingUpstream,
    modelsWrite: {
      models: [...existingModels, { source: 'manual', model }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const createStubChatEgress = <Op extends ChatTargetApi>(op: Op): ChatEgressPipeline<Op> => {
  const space = chatFactsFor<Op>();
  const ending = space.defineStage({
    name: `stub.${op}.egress`,
    request: { needs: chatEgressEntrySlots<Op>() },
    return: { provides: chatEgressExitSlots<Op>() },
    async execute(_facts, scope) {
      return {
        http: httpHead(501),
        outcome: { kind: 'error', source: 'local', error: { error: { message: `Unused ${op} egress` } } },
        usage: scope.createDeferred(async () => ({ kind: 'local' as const })),
      };
    },
  });
  return space.compose(`stub.${op}.egress`, {
    entry: chatEgressEntrySlots<Op>(),
    exit: chatEgressExitSlots<Op>(),
    stages: [],
    ending,
  });
};

const hasOperationTargets = (plugins: readonly UpstreamPlugin[], op: ChatTargetApi): boolean =>
  Object.keys(operationTargetsFor(plugins, op)).length > 0;

export const assembleThreeChatPipelines = (options: {
  readonly plugins: readonly UpstreamPlugin[];
  readonly search?: Pick<ChatSearchSubRequestEntries, 'localWebSearch'>;
  readonly keepAliveIntervalMs?: number;
}) => {
  const search: Pick<ChatSearchSubRequestEntries, 'localWebSearch'> = options.search ?? {
    localWebSearch: createMockLocalWebSearchEntry(async () => ({
      kind: 'provider',
      result: { type: 'ok', results: [] },
    })),
  };

  const openaiResponsesBody = createStubResponsesBody();
  const openaiChatCompletionsEgress = hasOperationTargets(options.plugins, 'openaiChatCompletions')
    ? createOpenAIChatCompletionsEgress(options.plugins)
    : createStubChatEgress('openaiChatCompletions');
  const anthropicMessagesEgress = hasOperationTargets(options.plugins, 'anthropicMessages')
    ? createAnthropicMessagesEgress(options.plugins)
    : createStubChatEgress('anthropicMessages');
  const geminiGenerateContentEgress = hasOperationTargets(options.plugins, 'geminiGenerateContent')
    ? createGeminiGenerateContentEgress(options.plugins)
    : createStubChatEgress('geminiGenerateContent');

  const targets: ChatBodyTargets = {
    openaiChatCompletions: () => openaiChatCompletionsBody,
    anthropicMessages: () => anthropicMessagesBody,
    geminiGenerateContent: () => geminiGenerateContentBody,
    openaiResponses: () => openaiResponsesBody,
  };

  const openaiChatCompletionsBody = createOpenAIChatCompletionsBody({
    egress: openaiChatCompletionsEgress,
    targets,
  });
  const anthropicMessagesBody = createAnthropicMessagesBody({
    egress: anthropicMessagesEgress,
    targets,
    search,
  });
  const geminiGenerateContentBody = createGeminiGenerateContentBody({
    egress: geminiGenerateContentEgress,
    targets,
  });

  const keepAliveOpt = options.keepAliveIntervalMs !== undefined
    ? { keepAliveIntervalMs: options.keepAliveIntervalMs }
    : {};

  const openaiChatCompletionsHttp = asEntry(createOpenAIChatCompletionsHttp({
    body: openaiChatCompletionsBody,
    plugins: options.plugins,
    ...keepAliveOpt,
  }));
  const anthropicMessagesHttp = asEntry(createAnthropicMessagesHttp({
    body: anthropicMessagesBody,
    plugins: options.plugins,
    ...keepAliveOpt,
  }));
  const geminiGenerateContentHttp = asEntry(createGeminiGenerateContentHttp({
    body: geminiGenerateContentBody,
    plugins: options.plugins,
    ...keepAliveOpt,
  }));

  return {
    openaiChatCompletionsEgress,
    anthropicMessagesEgress,
    geminiGenerateContentEgress,
    openaiChatCompletionsBody,
    anthropicMessagesBody,
    geminiGenerateContentBody,
    openaiChatCompletionsHttp,
    anthropicMessagesHttp,
    geminiGenerateContentHttp,
  };
};

export type { HttpStreamError };
