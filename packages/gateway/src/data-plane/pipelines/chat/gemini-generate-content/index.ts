import { createGeminiGenerateContentCountTokensPipeline } from './count-tokens/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from './lib/affinity.ts';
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
import { encodeGeminiGenerateContentHttpStage } from './stages/encode-http.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentBodyStage } from './stages/route-body.ts';
import { shapeGeminiGenerateContentBodyStage } from './stages/shape-body.ts';
import { shapeGeminiGenerateContentEgressStage } from './stages/shape-egress.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isGeminiGenerateContentFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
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
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

const createGeminiGenerateContentBodyStages = (peerBodies: ChatPeerBodies) => {
  const egress = compose({
    name: 'gateway:gemini-generate-content:egress',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: OPERATION_RESPONSE,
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
      createDispatchUpstreamStage('geminiGenerateContent'),
    ],
  });

  return [
    shapeGeminiGenerateContentBodyStage,
    routeGeminiGenerateContentBodyStage.to({
      self: egress,
      openaiChatCompletions: peerBodies.openaiChatCompletions,
      anthropicMessages: peerBodies.anthropicMessages,
      openaiResponses: peerBodies.openaiResponses,
    }),
  ] as const;
};

export interface GeminiGenerateContentEntries {
  readonly action: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
}

export const assembleGeminiGenerateContent = (peerBodies: ChatPeerBodies): {
  readonly body: ChatBodyPipeline<'geminiGenerateContent'>;
  readonly compileEntries: () => GeminiGenerateContentEntries;
} => {
  const bodyStages = createGeminiGenerateContentBodyStages(peerBodies);

  const body: ChatBodyPipeline<'geminiGenerateContent'> = compose({
    name: 'gateway:gemini-generate-content:body',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
    request: CHAT_BODY_REQUEST,
    response: OPERATION_RESPONSE,
    stages: bodyStages,
  });

  const generatePipeline = compose({
    name: 'gateway:gemini-generate-content',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentHttpStage,
      encodeGeminiGenerateContentHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createUnwrapAffinityStage('geminiGenerateContent', {
        unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('geminiGenerateContent', {
        project: projectGeminiGenerateContentAffinityIngress,
      }),
      stampGeminiGenerateContentAffinityEgressStage,
      ...bodyStages,
    ],
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline();

  const actionRouterPipeline = compose({
    name: 'gateway:gemini-generate-content:action',
    spaces: [gatewaySpace],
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
    body,
    compileEntries: () => ({
      action: compile(actionRouterPipeline),
      generate: compile(generatePipeline),
      countTokens: compile(countTokensPipeline),
      panicResponse: geminiGenerateContentPanicResponse,
    }),
  };
};
