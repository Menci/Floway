import { createAnthropicMessagesCountTokensEntry } from './count-tokens/index.ts';
import { analyzeAnthropicMessagesAffinity } from './lib/affinity.ts';
import {
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
} from './lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from './lib/shape.ts';
import {
  anthropicMessagesUsageOptions,
  createAnthropicMessagesStreamCompletenessTracker,
} from './lib/usage.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { applyAnthropicMessagesAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { encodeAnthropicMessagesHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesBodyStage } from './stages/route-body.ts';
import { shapeAnthropicMessagesBodyStage } from './stages/shape-body.ts';
import { shapeAnthropicMessagesEgressStage } from './stages/shape-egress.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  enterCoreStage,
  GATEWAY_ANTHROPIC_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  streamDeliverySpace,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  chatAttemptTargetsSpaces,
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  enterChatBodyStage,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createAnthropicMessagesBody = (
  deps: ChatBodyDeps,
): ChatBodyPipeline<'anthropicMessages'> => {
  const egress = compose({
    name: 'gateway:anthropic-messages:egress',
    spaces: [gatewayBodySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessages', {
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isInBandError: isAnthropicMessagesErrorEvent,
        usage: anthropicMessagesUsageOptions,
      }),
      shapeAnthropicMessagesEgressStage,
      createEnforceStreamCompletenessStage('anthropicMessages', {
        missingTerminalMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
        createTracker: createAnthropicMessagesStreamCompletenessTracker,
      }),
      createDispatchUpstreamStage('anthropicMessages').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessages'),
      ),
    ],
  });

  return compose({
    name: 'gateway:anthropic-messages:body',
    spaces: [gatewayBodySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      answerClaudeCodeProbeStage,
      shimAnthropicMessagesWebSearchStage,
      shapeAnthropicMessagesBodyStage,
      routeAnthropicMessagesBodyStage.to({
        self: egress,
        openaiResponses: deps.peerBodies.openaiResponses,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateAnthropicMessagesEntriesDeps extends ChatBodyDeps {
  readonly body?: ChatBodyPipeline<'anthropicMessages'>;
}

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createAnthropicMessagesEntries = (
  deps: CreateAnthropicMessagesEntriesDeps,
): AnthropicMessagesEntries => {
  const body = deps.body ?? createAnthropicMessagesBody(deps);

  const core = compose({
    name: 'gateway:anthropic-messages:core',
    spaces: [
      gatewayBodySpace,
      modelRoutedSpace,
      gatewayCandidatesSpace,
      chatAttemptTargetsSpaces.anthropicMessages,
      protocolOpSpaces.anthropicMessages,
    ],
    request: GATEWAY_ANTHROPIC_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createResolveAffinityStage('anthropicMessages', {
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createRunChatFailoverStage('anthropicMessages'),
      applyAnthropicMessagesAffinityEgressStage,
      enterChatBodyStage.to({ body }),
    ],
  });

  const generatePipeline = compose({
    name: 'gateway:anthropic-messages:http',
    spaces: [
      inboundHttpSpace,
      outboundHttpHeadSpace,
      modelRoutedSpace,
      streamDeliverySpace,
      protocolOpSpaces.anthropicMessages,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesHttpStage,
      encodeAnthropicMessagesHttpStage,
      enterCoreStage.to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    countTokens: createAnthropicMessagesCountTokensEntry({ plugins: deps.plugins }),
    panicResponse: anthropicMessagesPanicResponse,
  };
};
