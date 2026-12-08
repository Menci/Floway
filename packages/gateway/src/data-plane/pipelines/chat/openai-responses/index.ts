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
import {
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
} from './space.ts';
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
import { buildUpstreamTargetsForOp, createDispatchUpstreamStage } from '../../common/dispatch-upstream.ts';
import { createFailoverStage } from '../../common/failover.ts';
import { HTTP_PIPELINE_REQUEST, HTTP_PIPELINE_RESPONSE } from '../../common/http-encode.ts';
import type { HttpPipelineRequest, HttpPipelineResponse } from '../../common/http-host.ts';
import {
  createMeteringStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/metering.ts';
import { createResolveCandidatesStage } from '../../common/resolve-candidates.ts';
import {
  createEnterHttpCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  type GatewayServices,
} from '../../common/space.ts';
import { isOpenAIResponsesFirstOutputToken } from '../common/first-output-token.ts';
import { createResolveAffinityStage } from '../common/resolve-affinity.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/space.ts';
import { createStreamCompletenessStage } from '../common/stream-completeness.ts';
import { createTranslateEdge, executePairwiseTranslation } from '../common/translate.ts';
import { compile, type CompiledPipeline } from '@floway-dev/pipeline';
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
  readonly httpEntry: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly compactEntry: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly webSocketEntry: OpenAIResponsesWebSocketEntry;
  readonly createWebSocketHandler: (
    options?: Omit<OpenAIResponsesWebSocketHandlerDeps, 'entry'>,
  ) => ReturnType<typeof createOpenAIResponsesWebSocketHandler>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIResponsesEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatBodyPipeline<'openaiResponses'> =>
  gatewayCoreSpaces.openaiResponses.compose('gateway:openai-responses:egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createMeteringStage('openaiResponses', {
        name: 'openai-responses:metering',
        operation: 'chat',
        isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
        isInBandError: event => event.type === 'error' || event.type === 'response.failed',
        usage: {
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
        },
      }),
      applyAliasRulesStage,
      nullUnresolvedFunctionCallNamespaceStage,
      applyRoleCompatibilityStage,
      forceStoreFalseStage,
      normalizeUsageStage,
      vendorDeepSeekNormalizeStage,
      vendorQwenNormalizeStage,
      createStreamCompletenessStage('openaiResponses', {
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
      createDispatchUpstreamStage('openaiResponses', {
        name: 'openai-responses:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiResponses')),
    ],
  });

const dispatchTargetStage = gatewayCoreSpaces.openaiResponses.stage.branch({
  name: 'openai-responses:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
    anthropicMessages: createTranslateEdge('anthropicMessages'),
    geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
    openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    if (targetApi === 'anthropicMessages') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          return { ...trip, target: { body: trip.target, anthropicBeta: [] } };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    if (targetApi === 'geminiGenerateContent') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'geminiGenerateContent',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          const { model: _model, ...target } = trip.target;
          return { ...trip, target };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      candidate: req.candidate,
      payload: req.payload,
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
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
    return translated.response;
  },
});

export const createOpenAIResponsesBody = (
  deps: OpenAIResponsesPipelineDeps,
): ChatBodyPipeline<'openaiResponses'> => {
  const egress = createOpenAIResponsesEgress(deps.plugins);

  return gatewayCoreSpaces.openaiResponses.compose('gateway:openai-responses:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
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
      dispatchTargetStage.to({
        self: egress,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
      }),
    ],
  });
};

const enterBodyStage = gatewayCoreSpaces.openaiResponses.stage.branch({
  name: 'openai-responses:enter-body',
  request: CHAT_BODY_REQUEST,
  to: {
    body: {
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => await scope.to.body(req),
});

export const createOpenAIResponsesEntries = (
  deps: OpenAIResponsesEntriesDeps,
): OpenAIResponsesEntries => {
  const body = deps.body ?? createOpenAIResponsesBody(deps);

  const httpCore = gatewayCoreSpaces.openaiResponses.compose('gateway:openai-responses:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiResponses', {
        name: 'openai-responses:resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiResponses', {
        name: 'openai-responses:resolve-affinity',
        analyze: async (payload, scope) =>
          await analyzeOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: endpoints => openaiResponsesTarget.pick(endpoints),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createFailoverStage('openaiResponses', {
        name: 'openai-responses:failover',
        source: 'attemptTargets',
      }),
      openaiResponsesAffinityEgressStage,
      serializeStreamItemsStage,
      enterBodyStage.to({ body }),
    ],
  });

  const httpPipeline = gatewayHttpSpaces.openaiResponses.compose('gateway:openai-responses', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      openaiResponsesHttpSessionStage,
      createEnterHttpCoreStage('openaiResponses', {
        name: 'openai-responses:enter-core',
      }).to({ core: httpCore }),
    ],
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
export {
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
  openaiResponsesWebSocketEdgeSpace,
  type OpenAIResponsesCompactDelivery,
  type OpenAIResponsesHttpDelivery,
  type OpenAIResponsesInputErrorDetails,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWebSocketEdgeRequest,
  type OpenAIResponsesWebSocketEdgeResponse,
} from './space.ts';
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
  type OpenAIResponsesWebSocketHandlerDeps,
  type OpenAIResponsesWebSocketHandlers,
  type OpenAIResponsesWebSocketRequest,
  type OpenAIResponsesWebSocketResponse,
  type OpenAIResponsesWebSocketSocket,
  type OpenAIResponsesWebSocketUpgradeResolver,
} from './websocket.ts';
