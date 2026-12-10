import { createOpenAIResponsesCompactEntry } from './compact/index.ts';
import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from './lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesPanicResponse,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiResponsesTarget } from './lib/shape.ts';
import { billableUsageFromOpenAIResponsesEvent } from './lib/usage.ts';
import { openaiResponsesSessionSpace } from './space.ts';
import { applyOpenAIResponsesAliasRulesStage } from './stages/apply-alias-rules.ts';
import { applyOpenAIResponsesRoleCompatibilityStage } from './stages/apply-role-compatibility.ts';
import { disableOpenAIResponsesReasoningOnForcedToolChoiceStage } from './stages/disable-reasoning-on-forced-tool-choice.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { forceOpenAIResponsesStoreFalseStage } from './stages/force-store-false.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { normalizeOpenAIResponsesAssistantInputStage } from './stages/normalize-assistant-input.ts';
import { normalizeOpenAIResponsesEmptyToolsToolChoiceStage } from './stages/normalize-empty-tools-tool-choice.ts';
import { normalizeOpenAIResponsesUsageStage } from './stages/normalize-usage.ts';
import { normalizeOpenAIResponsesVendorDeepSeekStage } from './stages/normalize-vendor-deepseek.ts';
import { normalizeOpenAIResponsesVendorQwenStage } from './stages/normalize-vendor-qwen.ts';
import { nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage } from './stages/null-unresolved-function-call-namespace.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesBodyStage } from './stages/route-body.ts';
import {
  createRunOpenAIResponsesHostedToolsStage,
  type HostedToolsSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
import { serializeOpenAIResponsesStreamItemsStage } from './stages/serialize-stream-items.ts';
import { shimOpenAIResponsesAgentMessageStage } from './stages/shim-agent-message.ts';
import { shimOpenAIResponsesCollaborationStage } from './stages/shim-collaboration.ts';
import { shimOpenAIResponsesCompactTriggerStage } from './stages/shim-compact-trigger.ts';
import { shimOpenAIResponsesCustomToolStage } from './stages/shim-custom-tool.ts';
import { shimOpenAIResponsesStandaloneToolOutputStage } from './stages/shim-standalone-tool-output.ts';
import { stampOpenAIResponsesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripOpenAIResponsesPromptCacheKeyStage } from './stages/strip-prompt-cache-key.ts';
import {
  createOpenAIResponsesWebSocketHandler,
  OPENAI_RESPONSES_WEBSOCKET_REQUEST,
  type OpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketHandlerDeps,
} from './websocket/index.ts';
import { answerOpenAIResponsesWebSocketWarmupStage } from './websocket/stages/answer-websocket-warmup.ts';
import { manageOpenAIResponsesWebSocketSessionStage } from './websocket/stages/manage-session.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  requestOnlyUsageEntry,
  runFailoverStage,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isOpenAIResponsesFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import { compile, compose, type CompiledPipeline } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

export type { HostedToolsSubRequestEntries };

export interface CreateOpenAIResponsesBodyDeps extends ChatBodyDeps<'openaiResponses'> {
  readonly subRequests: HostedToolsSubRequestEntries;
}

export interface CreateOpenAIResponsesEntriesDeps extends CreateOpenAIResponsesBodyDeps {
  readonly generateBody?: ChatBodyPipeline<'openaiResponses'>;
}

export interface OpenAIResponsesEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly compact: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly webSocket: OpenAIResponsesWebSocketEntry;
  readonly createWebSocketHandler: (
    options?: Omit<OpenAIResponsesWebSocketHandlerDeps, 'entry'>,
  ) => ReturnType<typeof createOpenAIResponsesWebSocketHandler>;
  readonly panicResponse: (error: unknown) => Response;
}

const createOpenAIResponsesRoutingStages = (namePrefix?: string) => [
  createResolveCandidatesStage({
    ...(namePrefix !== undefined ? { name: `${namePrefix}:resolve-candidates` } : {}),
    kind: 'chat',
    supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
    missingModelError: openaiResponsesMissingModelError,
    unsupportedModelError: openaiResponsesUnsupportedModelError,
  }),
  createUnwrapAffinityStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:unwrap-affinity` } : {}),
    unwrap: async (payload, scope) =>
      await unwrapOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
    routingUnavailableError: openaiResponsesRoutingUnavailableError,
  }),
  runFailoverStage,
  createProjectAffinityIngressStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:project-affinity-ingress` } : {}),
    project: projectOpenAIResponsesAffinityIngress,
  }),
  stampOpenAIResponsesAffinityEgressStage,
  serializeOpenAIResponsesStreamItemsStage,
] as const;

const createOpenAIResponsesEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatBodyPipeline<'openaiResponses'> =>
  compose({
    name: 'gateway:openai-responses:egress',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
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
      applyOpenAIResponsesAliasRulesStage,
      nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage,
      applyOpenAIResponsesRoleCompatibilityStage,
      forceOpenAIResponsesStoreFalseStage,
      normalizeOpenAIResponsesUsageStage,
      normalizeOpenAIResponsesVendorDeepSeekStage,
      normalizeOpenAIResponsesVendorQwenStage,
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

const createOpenAIResponsesBodyStages = (deps: CreateOpenAIResponsesBodyDeps) => {
  const egress = createOpenAIResponsesEgress(deps.plugins);

  return [
    normalizeOpenAIResponsesAssistantInputStage,
    shimOpenAIResponsesAgentMessageStage,
    shimOpenAIResponsesStandaloneToolOutputStage,
    shimOpenAIResponsesCompactTriggerStage,
    shimOpenAIResponsesCollaborationStage,
    shimOpenAIResponsesCustomToolStage,
    createRunOpenAIResponsesHostedToolsStage({ subRequests: deps.subRequests }),
    disableOpenAIResponsesReasoningOnForcedToolChoiceStage,
    normalizeOpenAIResponsesEmptyToolsToolChoiceStage,
    stripOpenAIResponsesPromptCacheKeyStage,
    routeOpenAIResponsesBodyStage.to({
      self: egress,
      anthropicMessages: deps.peerBodies.anthropicMessages,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
    }),
  ] as const;
};

export const createOpenAIResponsesBody = (
  deps: CreateOpenAIResponsesBodyDeps,
): ChatBodyPipeline<'openaiResponses'> =>
  compose({
    name: 'gateway:openai-responses:body',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: createOpenAIResponsesBodyStages(deps),
  });

export const createOpenAIResponsesEntries = (
  deps: CreateOpenAIResponsesEntriesDeps,
): OpenAIResponsesEntries => {
  const generateBody = deps.generateBody ?? createOpenAIResponsesBody(deps);

  const generate = compile(compose({
    name: 'gateway:openai-responses',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      manageOpenAIResponsesHttpSessionStage,
      ...createOpenAIResponsesRoutingStages(),
      ...createOpenAIResponsesBodyStages(deps),
    ],
  }));

  const webSocket: OpenAIResponsesWebSocketEntry = compile(compose({
    name: 'gateway:openai-responses-websocket',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
      openaiResponsesSessionSpace,
    ],
    request: OPENAI_RESPONSES_WEBSOCKET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      manageOpenAIResponsesWebSocketSessionStage,
      ...createOpenAIResponsesRoutingStages('gateway:openai-responses-websocket'),
      answerOpenAIResponsesWebSocketWarmupStage,
      ...createOpenAIResponsesBodyStages(deps),
    ],
  }));

  const compact = createOpenAIResponsesCompactEntry({
    plugins: deps.plugins,
    generateBody,
  });

  return {
    generate,
    compact,
    webSocket,
    createWebSocketHandler: options => createOpenAIResponsesWebSocketHandler({ entry: webSocket, ...options }),
    panicResponse: openaiResponsesPanicResponse,
  };
};
