import {
  analyzeOpenAIResponsesAffinity,
  openaiResponsesAffinityEgressStage,
} from './affinity-egress.ts';
import {
  compactTriggerShimStage,
  createOpenAIResponsesCompactEntry,
} from './compact.ts';
import {
  encodeOpenAIResponsesHttpStage,
  openaiResponsesPanicResponse,
} from './encode-http.ts';
import {
  openaiResponsesBodySpace,
  openaiResponsesHttpSpace,
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
} from './facts.ts';
import { billableUsageFromOpenAIResponsesEvent } from './lib/usage.ts';
import { parseOpenAIResponsesHttpStage } from './parse-http.ts';
import {
  agentMessageShimStage,
  applyAliasRulesStage,
  applyRoleCompatibilityStage,
  disableReasoningOnForcedToolChoiceStage,
  forceStoreFalseStage,
  normalizeAssistantInputStage,
  normalizeEmptyToolsToolChoiceStage,
  normalizeUsageStage,
  nullUnresolvedFunctionCallNamespaceStage,
  serializeStreamItemsStage,
  standaloneToolOutputShimStage,
  stripPromptCacheKeyStage,
  vendorDeepSeekNormalizeStage,
  vendorQwenNormalizeStage,
} from './shape.ts';
import { collaborationShimStage } from './stages/collaboration-shim.ts';
import {
  createOpenAIResponsesHostedToolsStage,
  type HostedToolsSubRequestEntries,
} from './stages/hosted-tools/index.ts';
import { openaiResponsesHttpSessionStage } from './stages/session.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  createOpenAIResponsesWebSocketHandler,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketHandlerDeps,
} from './websocket.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/compute-usage.ts';
import { buildUpstreamTargetsForOp, createDispatchUpstreamStage } from '../../common/dispatch-upstream.ts';
import { defineGatewayOpFacts, type GatewayServices } from '../../common/facts.ts';
import { createFailoverStage } from '../../common/failover.ts';
import { HTTP_PIPELINE_ENTRY, HTTP_PIPELINE_EXIT } from '../../common/http-encode.ts';
import type { HttpPipelineEntryInput, HttpPipelineEntryOutput } from '../../common/http-host.ts';
import { createMeasurePerformanceStage } from '../../common/measure-performance.ts';
import { recordUsageStage } from '../../common/record-usage.ts';
import { createResolveCandidatesStage } from '../../common/resolve-candidates.ts';
import {
  CHAT_BODY_ENTRY,
  CHAT_BODY_EXIT,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/facts.ts';
import { isOpenAIResponsesFirstOutputToken } from '../common/first-output-token.ts';
import { createResolveAffinityStage } from '../common/resolve-affinity.ts';
import { createStreamCompletenessStage } from '../common/stream-completeness.ts';
import { createTranslateEdge, executePairwiseTranslation } from '../common/translate.ts';
import { compile, required, type CompiledPipeline } from '@floway-dev/pipeline';
import type { BillableUsage, ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIResponsesPipelineDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: Omit<ChatPeerBodies, 'openaiResponses'>;
  readonly subRequests: HostedToolsSubRequestEntries;
}

export interface OpenAIResponsesEntriesDeps extends OpenAIResponsesPipelineDeps {
  readonly body?: ChatBodyPipeline<'openaiResponses'>;
}

export interface OpenAIResponsesEntries {
  readonly httpEntry: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly compactEntry: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly webSocketEntry: OpenAIResponsesWebSocketEntry;
  readonly createWebSocketHandler: (
    options?: Omit<OpenAIResponsesWebSocketHandlerDeps, 'entry'>,
  ) => ReturnType<typeof createOpenAIResponsesWebSocketHandler>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIResponsesEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatBodyPipeline<'openaiResponses'> =>
  openaiResponsesBodySpace.compose('gateway:openai-responses:egress', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiResponses'>({
        name: 'openai-responses:measure-performance',
        operation: 'chat',
        isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
        isInBandError: event => event.type === 'error' || event.type === 'response.failed',
      }),
      createComputeUsageStage<'openaiResponses'>({
        name: 'openai-responses:compute-usage',
        createStreamAccumulator: ctx => {
          let latestBillable: BillableUsage | undefined;
          return {
            observe: event => {
              const reported = billableUsageFromOpenAIResponsesEvent(event);
              if (reported !== null) latestBillable = reported;
            },
            finish: ({ completedNormally }) => {
              if (latestBillable !== undefined) {
                return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
              }
              return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
            },
          };
        },
      }),
      applyAliasRulesStage,
      nullUnresolvedFunctionCallNamespaceStage,
      applyRoleCompatibilityStage,
      forceStoreFalseStage,
      normalizeUsageStage,
      vendorDeepSeekNormalizeStage,
      vendorQwenNormalizeStage,
      createStreamCompletenessStage<'openaiResponses'>({
        name: 'openai-responses:stream-completeness',
        missingTerminalMessage: OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
        createTracker: () => {
          let complete = false;
          return {
            observe: event => {
              if (isOpenAIResponsesTerminalEvent(event) || isOpenAIResponsesErrorEvent(event)) {
                complete = true;
              }
            },
            isComplete: () => complete,
          };
        },
      }),
    ],
    tail: createDispatchUpstreamStage('openaiResponses', {
      name: 'openai-responses:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'openaiResponses'),
  });

const dispatchTargetStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:route-body',
  needs: CHAT_BODY_ENTRY,
  returns: CHAT_BODY_EXIT,
  into: {
    self: {
      response: {
        needs: CHAT_BODY_EXIT,
      },
    },
    anthropicMessages: createTranslateEdge(defineGatewayOpFacts<'anthropicMessages'>()),
    geminiGenerateContent: createTranslateEdge(defineGatewayOpFacts<'geminiGenerateContent'>()),
    openaiChatCompletions: createTranslateEdge(defineGatewayOpFacts<'openaiChatCompletions'>()),
  },
  execute: async (facts, scope) => {
    const targetApi = openaiResponsesTarget.pick(facts.model.endpoints);
    if (targetApi === 'openaiResponses') {
      return await scope.into.self(facts);
    }

    if (targetApi === 'anthropicMessages') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        candidate: facts.candidate,
        payload: facts.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          return { ...trip, target: { body: trip.target, anthropicBeta: [] } };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.into.anthropicMessages({ ...facts, payload: targetPayload }),
      });
      return translated.answer;
    }

    if (targetApi === 'geminiGenerateContent') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'geminiGenerateContent',
        candidate: facts.candidate,
        payload: facts.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          const { model: _model, ...target } = trip.target;
          return { ...trip, target };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.into.geminiGenerateContent({ ...facts, payload: targetPayload }),
      });
      return translated.answer;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      candidate: facts.candidate,
      payload: facts.payload,
      scope,
      translate: async (payload, options) => {
        const trip = await routeOpenAIResponsesViaOpenAIChatCompletions({ ...payload, stream: true as const }, options);
        if (trip.type === 'input-error') return trip;
        // `readOpenAIChatCompletionsEvents` handles `OpenAIChatCompletionsErrorEvent`
        // (`chunk.error`) at runtime; widen only the target stream frame signature.
        return {
          ...trip,
          events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
        };
      },
      renderInputError: error => openaiResponsesInputProtocolError(error),
      callTarget: targetPayload => scope.into.openaiChatCompletions({ ...facts, payload: targetPayload }),
    });
    return translated.answer;
  },
});

export const createOpenAIResponsesBody = (
  deps: OpenAIResponsesPipelineDeps,
): ChatBodyPipeline<'openaiResponses'> => {
  const egress = createOpenAIResponsesEgress(deps.plugins);

  return openaiResponsesBodySpace.compose('gateway:openai-responses:body', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      normalizeAssistantInputStage,
      agentMessageShimStage,
      standaloneToolOutputShimStage,
      compactTriggerShimStage,
      collaborationShimStage,
      createOpenAIResponsesHostedToolsStage({ subRequests: deps.subRequests }),
      disableReasoningOnForcedToolChoiceStage,
      normalizeEmptyToolsToolChoiceStage,
      stripPromptCacheKeyStage,
    ],
    tail: dispatchTargetStage,
    targets: {
      self: egress,
      anthropicMessages: deps.peerBodies.anthropicMessages,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
    },
  });
};

const httpEnterBodyStage = openaiResponsesHttpSpace.defineStage({
  name: 'openai-responses:enter-body',
  needs: {
    'http.headers': required,
    candidate: required,
    upstream: required,
    model: required,
    payload: required,
    delivery: required,
    modelId: required,
    attemptTarget: required,
  },
  into: {
    body: {
      space: openaiResponsesBodySpace,
      request: {
        consumes: ['delivery', 'modelId', 'attemptTarget'],
      },
      response: {
        needs: CHAT_BODY_EXIT,
      },
    },
  },
  execute: async (facts, scope) => {
    const {
      delivery: _delivery,
      modelId: _modelId,
      attemptTarget: _attemptTarget,
      ...bodyFacts
    } = facts;
    return await scope.into.body(bodyFacts);
  },
});

export const createOpenAIResponsesEntries = (
  deps: OpenAIResponsesEntriesDeps,
): OpenAIResponsesEntries => {
  const body = deps.body ?? createOpenAIResponsesBody(deps);

  const httpPipeline = openaiResponsesHttpSpace.compose('gateway:openai-responses', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      openaiResponsesHttpSessionStage,
      createResolveCandidatesStage<'openaiResponses'>({
        name: 'openai-responses:resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage<'openaiResponses'>({
        name: 'openai-responses:resolve-affinity',
        analyze: async (payload, scope) =>
          await analyzeOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: endpoints => openaiResponsesTarget.pick(endpoints),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createFailoverStage<'openaiResponses'>({
        name: 'openai-responses:failover',
        source: 'attemptTargets',
      }),
      openaiResponsesAffinityEgressStage,
      serializeStreamItemsStage,
    ],
    tail: httpEnterBodyStage,
    targets: { body },
  });

  const httpEntry = compile(httpPipeline);
  const compactEntry = createOpenAIResponsesCompactEntry({ plugins: deps.plugins, body });
  const webSocketEntry = createOpenAIResponsesWebSocketEntry(body);

  return {
    httpEntry,
    compactEntry,
    webSocketEntry,
    createWebSocketHandler: options => createOpenAIResponsesWebSocketHandler({ entry: webSocketEntry, ...options }),
    panicResponse: openaiResponsesPanicResponse,
  };
};

export {
  analyzeOpenAIResponsesAffinity,
  applyOpenAIResponsesAffinityToCompaction,
  openaiResponsesAffinityEgressStage,
  openaiResponsesCompactAffinityEgressStage,
  wrapOpenAIResponsesAffinityStream,
} from './affinity-egress.ts';
export {
  compactTriggerShimStage,
  createOpenAIResponsesCompactEntry,
  type CreateOpenAIResponsesCompactEntryDeps,
} from './compact.ts';
export {
  createEncodeOpenAIResponsesHttpStage,
  encodeOpenAIResponsesHttpStage,
  OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS,
  openaiResponsesPanicResponse,
  openAIResponsesErrorHttpStatus,
  serializeSseFrame,
  type EncodeOpenAIResponsesHttpOptions,
} from './encode-http.ts';
export {
  openaiResponsesBodySpace,
  openaiResponsesCompactSpace,
  openaiResponsesHttpSpace,
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
  openaiResponsesWebSocketSpace,
  type OpenAIResponsesCompactDelivery,
  type OpenAIResponsesHttpDelivery,
  type OpenAIResponsesInputErrorDetails,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWebSocketExtraRequestFacts,
} from './facts.ts';
export {
  completeOpenAIResponsesCompaction,
  containsCompactionTrigger,
  expandShimCompactionItems,
  isOpenAIResponsesCompactShimItem,
  SUMMARY_PREFIX,
} from './lib/compact.ts';
export {
  createOpenAIResponsesResponseId,
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
export {
  completeOpenAIResponsesEventResource,
  completeResponseResource,
  completeUsage,
  type ResponseResourceSources,
} from './lib/response-resource.ts';
export {
  PreviousResponseNotFoundError,
  previousResponseNotFoundProtocolError,
} from './lib/session-store.ts';
export {
  billableUsageFromOpenAIResponsesEvent,
  billableUsageFromOpenAIResponsesResult,
  normalizeOpenAIResponsesUsageObject,
  sumOpenAIResponsesUsage,
} from './lib/usage.ts';
export {
  parseOpenAIResponsesHttpStage,
  parseOpenAIResponsesJsonBody,
} from './parse-http.ts';
export { collaborationShimStage, hasCollaborationNamespace } from './stages/collaboration-shim.ts';
export {
  createOpenAIResponsesHostedToolsStage,
  type CreateHostedToolsStageOptions,
  type HostedToolRegistration,
  type HostedToolsSubRequestEntries,
} from './stages/hosted-tools/index.ts';
export {
  openaiResponsesCompactSessionStage,
  openaiResponsesHttpSessionStage,
  openaiResponsesWebSocketSessionStage,
} from './stages/session.ts';
export {
  createOpenAIResponsesWebSocketEntry,
  createOpenAIResponsesWebSocketHandler,
  initOpenAIResponsesWebSocketUpgradeResolver,
  INTERRUPT_UPSTREAM_ABORT_WARNING_MS,
  KEEP_ALIVE_EVENT_TYPE,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketEntryInput,
  type OpenAIResponsesWebSocketEntryOutput,
  type OpenAIResponsesWebSocketHandlerDeps,
  type OpenAIResponsesWebSocketHandlers,
  type OpenAIResponsesWebSocketSocket,
  type OpenAIResponsesWebSocketUpgradeResolver,
} from './websocket.ts';
