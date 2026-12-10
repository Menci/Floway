import { analyzeOpenAIChatCompletionsAffinity } from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsPanicResponse,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiChatCompletionsTarget } from './lib/shape.ts';
import { openaiChatCompletionsUsageOptions } from './lib/usage.ts';
import { applyOpenAIChatCompletionsAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { encodeOpenAIChatCompletionsHttpStage } from './stages/encode-http.ts';
import { normalizeOpenAIChatCompletionsUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsBodyStage } from './stages/route-body.ts';
import { shapeOpenAIChatCompletionsBodyStage } from './stages/shape-body.ts';
import { shapeOpenAIChatCompletionsEgressStage } from './stages/shape-egress.ts';
import {
  buildUpstreamTargetsForOp,
  chatStreamDeliverySpace,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  chatAttemptTargetsSpaces,
  createResolveAffinityStage,
  enterChatBodyStage,
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createOpenAIChatCompletionsBody = (
  deps: ChatBodyDeps,
): ChatBodyPipeline<'openaiChatCompletions'> => {
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  const egress = compose({
    name: 'gateway:openai-chat-completions:egress',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('openaiChatCompletions', {
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
        usage: openaiChatCompletionsUsageOptions,
      }),
      normalizeOpenAIChatCompletionsUsageStage,
      shapeOpenAIChatCompletionsEgressStage,
      createDispatchUpstreamStage('openaiChatCompletions').to(
        buildUpstreamTargetsForOp(deps.plugins, 'openaiChatCompletions'),
      ),
    ],
  });

  return compose({
    name: 'gateway:openai-chat-completions:body',
    spaces: [gatewayBodySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeOpenAIChatCompletionsBodyStage,
      routeOpenAIChatCompletionsBodyStage.to({
        self: egress,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        openaiResponses: deps.peerBodies.openaiResponses,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateOpenAIChatCompletionsEntriesDeps extends ChatBodyDeps {
  readonly body?: ChatBodyPipeline<'openaiChatCompletions'>;
}

export interface OpenAIChatCompletionsEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIChatCompletionsEntries = (
  deps: CreateOpenAIChatCompletionsEntriesDeps,
): OpenAIChatCompletionsEntries => {
  const body = deps.body ?? createOpenAIChatCompletionsBody(deps);

  const core = compose({
    name: 'gateway:openai-chat-completions:core',
    spaces: [
      gatewayBodySpace,
      modelRoutedSpace,
      gatewayCandidatesSpace,
      chatAttemptTargetsSpaces.openaiChatCompletions,
      protocolOpSpaces.openaiChatCompletions,
    ],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiChatCompletions', {
        analyze: (payload, scope) => analyzeOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      createRunChatFailoverStage('openaiChatCompletions'),
      applyOpenAIChatCompletionsAffinityEgressStage,
      enterChatBodyStage.to({ body }),
    ],
  });

  const generatePipeline = compose({
    name: 'gateway:openai-chat-completions:http',
    spaces: [
      inboundHttpSpace,
      outboundHttpHeadSpace,
      modelRoutedSpace,
      chatStreamDeliverySpace,
      protocolOpSpaces.openaiChatCompletions,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      encodeOpenAIChatCompletionsHttpStage,
      enterCoreStage.to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    panicResponse: openaiChatCompletionsPanicResponse,
  };
};
