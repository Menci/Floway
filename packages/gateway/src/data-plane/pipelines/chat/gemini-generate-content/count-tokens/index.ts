import { encodeGeminiGenerateContentCountTokensHttpStage } from './stages/encode-http.ts';
import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentCountTokensTargetStage } from './stages/route-target.ts';
import { shapeGeminiGenerateContentCountTokensAnthropicRequestStage } from './stages/shape-anthropic-request.ts';
import { shapeGeminiGenerateContentCountTokensEgressStage } from './stages/shape-egress.ts';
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
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../../common/index.ts';
import { createResolveAffinityStage } from '../../common/index.ts';
import { analyzeGeminiGenerateContentAffinity } from '../lib/affinity.ts';
import {
  COUNT_TOKENS_TARGET_REQUEST,
  COUNT_TOKENS_TARGET_RESPONSE,
  geminiGenerateContentCountTokensTarget,
} from '../lib/count-tokens.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/encode-http.ts';
import type { Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { geminiGenerateContentCountTokensTarget } from '../lib/count-tokens.ts';

export const createGeminiGenerateContentCountTokensPipeline = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): Pipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:native-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      shapeGeminiGenerateContentCountTokensEgressStage,
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens')),
    ],
  });

  const translatedAnthropicEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:gemini-generate-content-count-tokens:anthropic-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      shapeGeminiGenerateContentCountTokensAnthropicRequestStage,
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens')),
    ],
  });

  const core = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('geminiGenerateContentCountTokens', {
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
      }),
      createResolveAffinityStage('geminiGenerateContentCountTokens', {
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentCountTokensTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createRunFailoverStage('geminiGenerateContentCountTokens', {
        source: 'attemptTargets',
      }),
      routeGeminiGenerateContentCountTokensTargetStage.to({
        self: nativeEgress,
        anthropicMessages: translatedAnthropicEgress,
      }),
    ],
  });

  return gatewayHttpSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseGeminiGenerateContentCountTokensHttpStage,
      encodeGeminiGenerateContentCountTokensHttpStage,
      createEnterCoreStage('geminiGenerateContentCountTokens').to({ core }),
    ],
  });
};
