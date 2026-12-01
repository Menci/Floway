import { createAnthropicMessagesBody } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/body.ts';
import { createAnthropicMessagesEgress } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages/egress.ts';
import {
  chatEgressEntrySlots,
  chatEgressExitSlots,
  chatFactsFor,
  type AlphaSearchSubRequestEntry,
  type ChatBodyTargets,
  type ChatEgressPipeline,
  type ChatSearchSubRequestEntries,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentBody } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentEgress } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/egress.ts';
import { createOpenAIChatCompletionsBody } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsEgress } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/egress.ts';
import { createOpenAIResponsesBody, type OpenAIResponsesSubRequestEntries } from '../../../../../src/data-plane/pipelines/chat/openai-responses/body.ts';
import { createOpenAIResponsesEgress } from '../../../../../src/data-plane/pipelines/chat/openai-responses/egress.ts';
import { createOpenAIResponsesHttp } from '../../../../../src/data-plane/pipelines/chat/openai-responses/http.ts';
import { createOpenAIResponsesWebSocketEntry } from '../../../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import { createOpenAIResponsesCompactEgress } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/egress.ts';
import { createOpenAIResponsesCompactHttp } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/http.ts';
import type { SelectedCandidate, UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { operationTargetsFor } from '../../../../../src/data-plane/pipelines/common/lib/plugins.ts';
import type { CreateGatewayServicesOptions, GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import type {
  OpenAIImagesEditsOperationEntry,
  OpenAIImagesEditsOperationExit,
} from '../../../../../src/data-plane/pipelines/image/openai-images-edits/operation.ts';
import type {
  OpenAIImagesGenerationsOperationEntry,
  OpenAIImagesGenerationsOperationExit,
} from '../../../../../src/data-plane/pipelines/image/openai-images-generations/operation.ts';
import { initRepo } from '../../../../../src/repo/index.ts';
import { createTestGatewayServices, httpHead } from '../../common/helpers.ts';
import { createMockLocalWebSearchEntry } from '../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  asEntry,
  defineFacts,
  optional,
  required,
  type Deferred,
  type Entry,
  type StageScope,
} from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIImagesEditsPayload,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import type {
  OpenAIResponsesOutputFunctionCallEx,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  upstreamFactsFor,
  type ChatTargetApi,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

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

const hasTargets = (plugins: readonly UpstreamPlugin[], op: ChatTargetApi): boolean =>
  Object.keys(operationTargetsFor(plugins, op)).length > 0;

export const createResponsesTestServices = async (
  overrides: Partial<CreateGatewayServicesOptions> = {},
) => {
  const result = createTestGatewayServices(overrides);
  initRepo(result.repo);
  await result.repo.apiKeys.save(result.apiKey);
  return result;
};

export const createMockOperationPipeline = <Op extends UpstreamOperation>(
  operation: Op,
  handler: (context: {
    readonly headers: HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<Op>;
    readonly scope: StageScope<UpstreamServices>;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<Op>;
    readonly usageModelKey?: string;
  }>,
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

export const createMockAlphaSearchEntry = (
  handler: (
    payload: JsonObject,
    services: Readonly<GatewayServices>,
    scope: StageScope<GatewayServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'alphaSearch'>;
    readonly usage?: Deferred<UsageObservation>;
    readonly candidate?: SelectedCandidate;
  }>,
): AlphaSearchSubRequestEntry => {
  const space = defineFacts<
    { 'http.headers': HttpHeaders; 'serve.startedAt': number; payload: JsonObject },
    {
      http: HttpResponseFact | null;
      outcome: UpstreamOutcome<'alphaSearch'>;
      usage: Deferred<UsageObservation>;
      candidate: SelectedCandidate;
    },
    GatewayServices
  >();
  const ending = space.defineStage({
    name: 'mock.alpha-search',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        payload: required<JsonObject>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    execute: (facts, scope) => handler(facts.payload, scope.services, scope),
  });
  return asEntry(space.compose('mock.alpha-search.entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      payload: required<JsonObject>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending,
  }));
};

export const createMockImageGenerationsEntry = (
  handler: (
    payload: OpenAIImagesGenerationsPayload,
    services: Readonly<GatewayServices>,
    scope: StageScope<GatewayServices>,
  ) => Promise<OpenAIImagesGenerationsOperationExit>,
): Entry<OpenAIImagesGenerationsOperationEntry, OpenAIImagesGenerationsOperationExit, GatewayServices> => {
  const space = defineFacts<
    { 'http.headers': HttpHeaders; 'serve.startedAt': number; payload: OpenAIImagesGenerationsPayload },
    {
      http: HttpResponseFact | null;
      outcome: UpstreamOutcome<'openaiImagesGenerations'>;
      usage: Deferred<UsageObservation>;
      candidate: SelectedCandidate;
    },
    GatewayServices
  >();
  const ending = space.defineStage({
    name: 'mock.image-generations',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        payload: required<OpenAIImagesGenerationsPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    execute: (facts, scope) => handler(facts.payload, scope.services, scope),
  });
  return asEntry(space.compose('mock.image-generations.entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      payload: required<OpenAIImagesGenerationsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending,
  }));
};

export const createMockImageEditsEntry = (
  handler: (
    payload: OpenAIImagesEditsPayload,
    requestedModel: string,
    services: Readonly<GatewayServices>,
    scope: StageScope<GatewayServices>,
  ) => Promise<OpenAIImagesEditsOperationExit>,
): Entry<OpenAIImagesEditsOperationEntry, OpenAIImagesEditsOperationExit, GatewayServices> => {
  const space = defineFacts<
    {
      'http.headers': HttpHeaders;
      'serve.startedAt': number;
      requestedModel: string;
      payload: OpenAIImagesEditsPayload;
    },
    {
      http: HttpResponseFact | null;
      outcome: UpstreamOutcome<'openaiImagesEdits'>;
      usage: Deferred<UsageObservation>;
      candidate: SelectedCandidate;
    },
    GatewayServices
  >();
  const ending = space.defineStage({
    name: 'mock.image-edits',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        requestedModel: required<string>(),
        payload: required<OpenAIImagesEditsPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    execute: (facts, scope) => handler(facts.payload, facts.requestedModel, scope.services, scope),
  });
  return asEntry(space.compose('mock.image-edits.entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesEditsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending,
  }));
};

export const defaultSubRequestEntries = (
  overrides: Partial<OpenAIResponsesSubRequestEntries> = {},
): OpenAIResponsesSubRequestEntries => ({
  alphaSearch: overrides.alphaSearch ?? createMockAlphaSearchEntry(async () => ({
    http: httpHead(501),
    outcome: { kind: 'error', source: 'local', error: { error: { message: 'Unused alpha search' } } },
  })),
  localWebSearch: overrides.localWebSearch ?? createMockLocalWebSearchEntry(async () => ({
    kind: 'provider',
    result: { type: 'ok', results: [] },
  })),
  imageGenerations: overrides.imageGenerations ?? createMockImageGenerationsEntry(async () => ({
    http: httpHead(501),
    outcome: { kind: 'error', source: 'local', error: { error: { message: 'Unused image generations' } } },
  })),
  imageEdits: overrides.imageEdits ?? createMockImageEditsEntry(async () => ({
    http: httpHead(501),
    outcome: { kind: 'error', source: 'local', error: { error: { message: 'Unused image edits' } } },
  })),
});

export const assembleResponsesPipelines = (options: {
  readonly plugins: readonly UpstreamPlugin[];
  readonly subRequests?: Partial<OpenAIResponsesSubRequestEntries>;
  readonly keepAliveIntervalMs?: number;
}) => {
  const subRequests = defaultSubRequestEntries(options.subRequests);
  const search: Pick<ChatSearchSubRequestEntries, 'localWebSearch'> = {
    localWebSearch: subRequests.localWebSearch,
  };

  const openaiResponsesEgress = createOpenAIResponsesEgress(options.plugins);
  const openaiChatCompletionsEgress = hasTargets(options.plugins, 'openaiChatCompletions')
    ? createOpenAIChatCompletionsEgress(options.plugins)
    : createStubChatEgress('openaiChatCompletions');
  const anthropicMessagesEgress = hasTargets(options.plugins, 'anthropicMessages')
    ? createAnthropicMessagesEgress(options.plugins)
    : createStubChatEgress('anthropicMessages');
  const geminiGenerateContentEgress = hasTargets(options.plugins, 'geminiGenerateContent')
    ? createGeminiGenerateContentEgress(options.plugins)
    : createStubChatEgress('geminiGenerateContent');
  const openaiResponsesCompactEgress = createOpenAIResponsesCompactEgress(options.plugins);

  const targets: ChatBodyTargets = {
    openaiResponses: () => openaiResponsesBody,
    openaiChatCompletions: () => openaiChatCompletionsBody,
    anthropicMessages: () => anthropicMessagesBody,
    geminiGenerateContent: () => geminiGenerateContentBody,
  };

  const openaiResponsesBody = createOpenAIResponsesBody({
    egress: openaiResponsesEgress,
    targets,
    subRequests,
  });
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

  const openaiResponsesHttp = asEntry(createOpenAIResponsesHttp({
    body: openaiResponsesBody,
    plugins: options.plugins,
    ...(options.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
  }));

  const openaiResponsesWebSocket = createOpenAIResponsesWebSocketEntry({
    body: openaiResponsesBody,
    plugins: options.plugins,
  });

  const openaiResponsesCompactHttp = asEntry(createOpenAIResponsesCompactHttp({
    egress: openaiResponsesCompactEgress,
    generate: openaiResponsesBody,
    plugins: options.plugins,
  }));

  return {
    openaiResponsesEgress,
    openaiResponsesBody,
    openaiResponsesHttp,
    openaiResponsesWebSocket,
    openaiResponsesCompactEgress,
    openaiResponsesCompactHttp,
  };
};

export const responsesEnvelope = (
  model: string,
  output: OpenAIResponsesOutputItemEx[],
  options?: {
    readonly id?: string;
    readonly status?: OpenAIResponsesResultEx['status'];
    readonly usage?: OpenAIResponsesResultEx['usage'];
    readonly error?: OpenAIResponsesResultEx['error'];
    readonly incompleteDetails?: OpenAIResponsesResultEx['incomplete_details'];
  },
): OpenAIResponsesResultEx => ({
  id: options?.id ?? 'resp_upstream_1',
  object: 'response',
  created_at: 1_700_000_000,
  status: options?.status ?? 'completed',
  error: options?.error ?? null,
  incomplete_details: options?.incompleteDetails ?? null,
  model,
  output,
  ...(options?.usage !== undefined ? { usage: options.usage } : {}),
});

export const responsesTextEvents = (
  model: string,
  text: string,
  options?: {
    readonly id?: string;
    readonly itemId?: string;
    readonly usage?: OpenAIResponsesResultEx['usage'];
  },
): OpenAIResponsesStreamEventEx[] => {
  const id = options?.id ?? 'resp_upstream_1';
  const itemId = options?.itemId ?? 'msg_upstream_1';
  const message: OpenAIResponsesOutputItemEx = {
    type: 'message',
    id: itemId,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const base = responsesEnvelope(model, [], { id, status: 'in_progress' });
  const done = responsesEnvelope(model, [message], {
    id,
    status: 'completed',
    usage: options?.usage ?? { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
  });
  return [
    { type: 'response.created', response: base, sequence_number: 0 },
    { type: 'response.in_progress', response: base, sequence_number: 1 },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: itemId, role: 'assistant', status: 'in_progress', content: [] },
      sequence_number: 2,
    },
    {
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
      sequence_number: 3,
    },
    {
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: text,
      sequence_number: 4,
    },
    {
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text,
      sequence_number: 5,
    },
    {
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] },
      sequence_number: 6,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: message,
      sequence_number: 7,
    },
    { type: 'response.completed', response: done, sequence_number: 8 },
  ];
};

export const responsesFunctionCallEvents = (
  model: string,
  call: {
    readonly id?: string;
    readonly callId: string;
    readonly name: string;
    readonly argumentsJson: string;
  },
  options?: {
    readonly responseId?: string;
    readonly usage?: OpenAIResponsesResultEx['usage'];
  },
): OpenAIResponsesStreamEventEx[] => {
  const responseId = options?.responseId ?? 'resp_tool_round_1';
  const itemId = call.id ?? 'fc_1';
  const itemDone: OpenAIResponsesOutputFunctionCallEx = {
    type: 'function_call',
    id: itemId,
    call_id: call.callId,
    name: call.name,
    arguments: call.argumentsJson,
    status: 'completed',
  };
  const base = responsesEnvelope(model, [], { id: responseId, status: 'in_progress' });
  const done = responsesEnvelope(model, [itemDone], {
    id: responseId,
    status: 'completed',
    usage: options?.usage ?? { input_tokens: 30, output_tokens: 12, total_tokens: 42 },
  });
  return [
    { type: 'response.created', response: base, sequence_number: 0 },
    { type: 'response.in_progress', response: base, sequence_number: 1 },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...itemDone, arguments: '', status: 'in_progress' },
      sequence_number: 2,
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: 0,
      delta: call.argumentsJson,
      sequence_number: 3,
    },
    {
      type: 'response.function_call_arguments.done',
      item_id: itemId,
      output_index: 0,
      arguments: call.argumentsJson,
      sequence_number: 4,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: itemDone,
      sequence_number: 5,
    },
    { type: 'response.completed', response: done, sequence_number: 6 },
  ];
};
