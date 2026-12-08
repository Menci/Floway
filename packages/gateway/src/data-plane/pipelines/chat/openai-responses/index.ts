import {
  createOpenAIResponsesCompactEntry,
  type CreateOpenAIResponsesCompactEntryDeps,
} from './compact/index.ts';
import { analyzeOpenAIResponsesAffinity } from './lib/affinity.ts';
import { openaiResponsesPanicResponse } from './lib/encode-http.ts';
import { billableUsageFromOpenAIResponsesEvent } from './lib/usage.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
} from './space.ts';
import { openaiResponsesAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { applyAliasRulesStage } from './stages/apply-alias-rules.ts';
import { applyRoleCompatibilityStage } from './stages/apply-role-compatibility.ts';
import { disableReasoningOnForcedToolChoiceStage } from './stages/disable-reasoning-on-forced-tool-choice.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { enterOpenAIResponsesBodyStage } from './stages/enter-body.ts';
import { forceStoreFalseStage } from './stages/force-store-false.ts';
import { openaiResponsesHttpSessionStage } from './stages/manage-session.ts';
import { normalizeAssistantInputStage } from './stages/normalize-assistant-input.ts';
import { normalizeEmptyToolsToolChoiceStage } from './stages/normalize-empty-tools-tool-choice.ts';
import { normalizeUsageStage } from './stages/normalize-usage.ts';
import { vendorDeepSeekNormalizeStage } from './stages/normalize-vendor-deepseek.ts';
import { vendorQwenNormalizeStage } from './stages/normalize-vendor-qwen.ts';
import { nullUnresolvedFunctionCallNamespaceStage } from './stages/null-unresolved-function-call-namespace.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesBodyStage } from './stages/route-body.ts';
import {
  createOpenAIResponsesHostedToolsStage,
  type HostedToolsSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
import { serializeStreamItemsStage } from './stages/serialize-stream-items.ts';
import { agentMessageShimStage } from './stages/shim-agent-message.ts';
import { collaborationShimStage } from './stages/shim-collaboration.ts';
import { compactTriggerShimStage } from './stages/shim-compact-trigger.ts';
import { standaloneToolOutputShimStage } from './stages/shim-standalone-tool-output.ts';
import { stripPromptCacheKeyStage } from './stages/strip-prompt-cache-key.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  createOpenAIResponsesWebSocketHandler,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketHandlerDeps,
} from './websocket/index.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  isOpenAIResponsesFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import { compile, type CompiledPipeline } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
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
      createRecordMeteringStage('openaiResponses', {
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
      createEnforceStreamCompletenessStage('openaiResponses', {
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
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiResponses')),
    ],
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
      routeOpenAIResponsesBodyStage.to({
        self: egress,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
      }),
    ],
  });
};

export const createOpenAIResponsesEntries = (
  deps: OpenAIResponsesEntriesDeps,
): OpenAIResponsesEntries => {
  const body = deps.body ?? createOpenAIResponsesBody(deps);

  const httpCore = gatewayCoreSpaces.openaiResponses.compose('gateway:openai-responses:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiResponses', {
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiResponses', {
        analyze: async (payload, scope) =>
          await analyzeOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: endpoints => openaiResponsesTarget.pick(endpoints),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createRunFailoverStage('openaiResponses', {
        source: 'attemptTargets',
      }),
      openaiResponsesAffinityEgressStage,
      serializeStreamItemsStage,
      enterOpenAIResponsesBodyStage.to({ body }),
    ],
  });

  const httpPipeline = gatewayHttpSpaces.openaiResponses.compose('gateway:openai-responses:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      openaiResponsesHttpSessionStage,
      createEnterCoreStage('openaiResponses').to({ core: httpCore }),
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

export { createOpenAIResponsesCompactEntry, type CreateOpenAIResponsesCompactEntryDeps };
export { openaiResponsesCompactAffinityEgressStage } from './compact/stages/apply-affinity-egress.ts';
export { openaiResponsesCompactSessionStage } from './compact/stages/manage-session.ts';
export {
  analyzeOpenAIResponsesAffinity,
  applyOpenAIResponsesAffinityToCompaction,
  wrapOpenAIResponsesAffinityStream,
} from './lib/affinity.ts';
export { hasCollaborationNamespace } from './lib/collaboration-shim.ts';
export {
  completeOpenAIResponsesCompaction,
  containsCompactionTrigger,
  expandShimCompactionItems,
  isOpenAIResponsesCompactShimItem,
  SUMMARY_PREFIX,
} from './lib/compact.ts';
export {
  OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS,
  openAIResponsesErrorHttpStatus,
  openaiResponsesPanicResponse,
} from './lib/encode-http.ts';
export {
  createOpenAIResponsesResponseId,
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
export { parseOpenAIResponsesJsonBody } from './lib/parse-http.ts';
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
  openaiResponsesInputProtocolError,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
  type OpenAIResponsesCompactDelivery,
  type OpenAIResponsesHttpDelivery,
  type OpenAIResponsesInputErrorDetails,
} from './space.ts';
export { openaiResponsesAffinityEgressStage } from './stages/apply-affinity-egress.ts';
export {
  createEncodeOpenAIResponsesHttpStage,
  encodeOpenAIResponsesHttpStage,
  type EncodeOpenAIResponsesHttpOptions,
} from './stages/encode-http.ts';
export { openaiResponsesHttpSessionStage } from './stages/manage-session.ts';
export { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
export {
  createOpenAIResponsesHostedToolsStage,
  type CreateHostedToolsStageOptions,
  type HostedToolRegistration,
  type HostedToolsSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
export { collaborationShimStage } from './stages/shim-collaboration.ts';
export { compactTriggerShimStage } from './stages/shim-compact-trigger.ts';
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
} from './websocket/index.ts';
export {
  openaiResponsesWebSocketEdgeSpace,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWebSocketEdgeRequest,
  type OpenAIResponsesWebSocketEdgeResponse,
} from './websocket/space.ts';
export { openaiResponsesWebSocketSessionStage } from './websocket/stages/manage-session.ts';
