import { createGeminiGenerateContentCountTokensPipeline } from './count-tokens/index.ts';
import { analyzeGeminiGenerateContentAffinity } from './lib/affinity.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentPanicResponse,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from './lib/encode-http.ts';
import { geminiGenerateContentGenerateTarget } from './lib/shape.ts';
import {
  createGeminiGenerateContentStreamCompletenessTracker,
  geminiGenerateContentUsageOptions,
} from './lib/usage.ts';
import { applyGeminiGenerateContentAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import { encodeGeminiGenerateContentHttpStage } from './stages/encode-http.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentBodyStage } from './stages/route-body.ts';
import { shapeGeminiGenerateContentBodyStage } from './stages/shape-body.ts';
import { shapeGeminiGenerateContentEgressStage } from './stages/shape-egress.ts';
import {
  buildUpstreamTargetsForOp,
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
  streamDeliverySpace,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  chatAttemptTargetsSpaces,
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  enterChatBodyStage,
  isGeminiGenerateContentFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createGeminiGenerateContentBody = (
  deps: ChatBodyDeps,
): ChatBodyPipeline<'geminiGenerateContent'> => {
  const egress = compose({
    name: 'gateway:gemini-generate-content:egress',
    spaces: [gatewayBodySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('geminiGenerateContent', {
        operation: 'chat',
        isFirstOutputToken: isGeminiGenerateContentFirstOutputToken,
        isInBandError: isGeminiGenerateContentErrorEvent,
        usage: geminiGenerateContentUsageOptions,
      }),
      shapeGeminiGenerateContentEgressStage,
      createEnforceStreamCompletenessStage('geminiGenerateContent', {
        missingTerminalMessage: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
        createTracker: createGeminiGenerateContentStreamCompletenessTracker,
      }),
      createDispatchUpstreamStage('geminiGenerateContent').to(
        buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContent'),
      ),
    ],
  });

  return compose({
    name: 'gateway:gemini-generate-content:body',
    spaces: [gatewayBodySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeGeminiGenerateContentBodyStage,
      routeGeminiGenerateContentBodyStage.to({
        self: egress,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        openaiResponses: deps.peerBodies.openaiResponses,
      }),
    ],
  });
};

export interface CreateGeminiGenerateContentEntriesDeps extends ChatBodyDeps {
  readonly body?: ChatBodyPipeline<'geminiGenerateContent'>;
}

export interface GeminiGenerateContentEntries {
  readonly action: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createGeminiGenerateContentEntries = (
  deps: CreateGeminiGenerateContentEntriesDeps,
): GeminiGenerateContentEntries => {
  const body = deps.body ?? createGeminiGenerateContentBody(deps);

  const core = compose({
    name: 'gateway:gemini-generate-content:core',
    spaces: [
      gatewayBodySpace,
      modelRoutedSpace,
      gatewayCandidatesSpace,
      chatAttemptTargetsSpaces.geminiGenerateContent,
      protocolOpSpaces.geminiGenerateContent,
    ],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createResolveAffinityStage('geminiGenerateContent', {
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createRunChatFailoverStage('geminiGenerateContent'),
      applyGeminiGenerateContentAffinityEgressStage,
      enterChatBodyStage.to({ body }),
    ],
  });

  const generatePipeline = compose({
    name: 'gateway:gemini-generate-content:http',
    spaces: [
      inboundHttpSpace,
      outboundHttpHeadSpace,
      modelRoutedSpace,
      streamDeliverySpace,
      protocolOpSpaces.geminiGenerateContent,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentHttpStage,
      encodeGeminiGenerateContentHttpStage,
      enterCoreStage.to({ core }),
    ],
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline({ plugins: deps.plugins });

  const actionRouterPipeline = compose({
    name: 'gateway:gemini-generate-content:action',
    spaces: [inboundHttpSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      routeGeminiGenerateContentActionStage.to({
        generate: generatePipeline,
        countTokens: countTokensPipeline,
      }),
    ],
  });

  return {
    action: compile(actionRouterPipeline),
    generate: compile(generatePipeline),
    countTokens: compile(countTokensPipeline),
    panicResponse: geminiGenerateContentPanicResponse,
  };
};
