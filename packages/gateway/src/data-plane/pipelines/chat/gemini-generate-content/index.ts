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
import {
  createEncodeGeminiGenerateContentHttpStage,
  type EncodeGeminiGenerateContentHttpOptions,
} from './stages/encode-http.ts';
import { enterGeminiGenerateContentBodyStage } from './stages/enter-body.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentBodyStage } from './stages/route-body.ts';
import { shapeGeminiGenerateContentBodyStage } from './stages/shape-body.ts';
import { shapeGeminiGenerateContentEgressStage } from './stages/shape-egress.ts';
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
  gatewayHttpBaseSpace,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  isGeminiGenerateContentFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export {
  createGeminiGenerateContentCountTokensPipeline,
  geminiGenerateContentCountTokensTarget,
} from './count-tokens/index.ts';
export { geminiGenerateContentPanicResponse } from './lib/encode-http.ts';
export { parseGeminiGenerateContentUrl } from './lib/parse-http.ts';
export { geminiGenerateContentGenerateTarget } from './lib/shape.ts';
export type { GeminiGenerateContentDelivery } from '../../common/index.ts';

export interface CreateGeminiGenerateContentBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createGeminiGenerateContentBody = (
  deps: CreateGeminiGenerateContentBodyDeps,
): ChatBodyPipeline<'geminiGenerateContent'> => {
  const egress = gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:egress', {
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
      createDispatchUpstreamStage('geminiGenerateContent', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContent')),
    ],
  });

  return gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:body', {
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

export interface CreateGeminiGenerateContentEntriesDeps extends CreateGeminiGenerateContentBodyDeps {
  readonly body?: ChatBodyPipeline<'geminiGenerateContent'>;
  readonly encodeOptions?: EncodeGeminiGenerateContentHttpOptions;
}

export interface GeminiGenerateContentEntries {
  readonly action: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createGeminiGenerateContentEntries = (
  deps: CreateGeminiGenerateContentEntriesDeps,
): GeminiGenerateContentEntries => {
  const body = deps.body ?? createGeminiGenerateContentBody(deps);

  const core = gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('geminiGenerateContent', {
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createResolveAffinityStage('geminiGenerateContent', {
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentGenerateTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createRunFailoverStage('geminiGenerateContent', {
        source: 'attemptTargets',
      }),
      applyGeminiGenerateContentAffinityEgressStage,
      enterGeminiGenerateContentBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseGeminiGenerateContentHttpStage,
      createEncodeGeminiGenerateContentHttpStage(deps.encodeOptions),
      createEnterCoreStage('geminiGenerateContent').to({ core }),
    ],
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline({ plugins: deps.plugins });

  const actionRouterPipeline = gatewayHttpBaseSpace.compose('gateway:gemini-generate-content:action', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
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
