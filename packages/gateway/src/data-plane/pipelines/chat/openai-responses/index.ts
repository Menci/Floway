import { createOpenAIResponsesCompactEntry } from './compact/index.ts';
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
import { customToolShimStage } from './stages/shim-custom-tool.ts';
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
  createRunChatFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  isOpenAIResponsesFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import { compile, type CompiledPipeline } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export type { HostedToolsSubRequestEntries };

export interface CreateOpenAIResponsesBodyDeps extends ChatBodyDeps<'openaiResponses'> {
  readonly subRequests: HostedToolsSubRequestEntries;
}

export interface CreateOpenAIResponsesEntriesDeps extends CreateOpenAIResponsesBodyDeps {
  readonly body?: ChatBodyPipeline<'openaiResponses'>;
}

export interface OpenAIResponsesEntries {
  readonly httpEntry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly compactEntry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly webSocketEntry: OpenAIResponsesWebSocketEntry;
  readonly createWebSocketHandler: (
    options?: Omit<OpenAIResponsesWebSocketHandlerDeps, 'entry'>,
  ) => ReturnType<typeof createOpenAIResponsesWebSocketHandler>;
  readonly panicResponse: (error: unknown) => Response;
}

const createOpenAIResponsesEgress = (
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
      createDispatchUpstreamStage('openaiResponses').to(
        buildUpstreamTargetsForOp(plugins, 'openaiResponses'),
      ),
    ],
  });

export const createOpenAIResponsesBody = (
  deps: CreateOpenAIResponsesBodyDeps,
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
      customToolShimStage,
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
  deps: CreateOpenAIResponsesEntriesDeps,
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
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createRunChatFailoverStage('openaiResponses'),
      openaiResponsesAffinityEgressStage,
      serializeStreamItemsStage,
      enterOpenAIResponsesBodyStage.to({ body }),
    ],
  });

  const httpPipeline = gatewayHttpSpaces.openaiResponses.compose('gateway:openai-responses:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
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
