import { applyAnthropicMessagesCountTokensGeminiRulesStage } from './stages/apply-gemini-rules.ts';
import { encodeAnthropicMessagesCountTokensHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesCountTokensTargetStage } from './stages/route-target.ts';
import { shapeAnthropicMessagesCountTokensEgressStage } from './stages/shape-egress.ts';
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
import { analyzeAnthropicMessagesAffinity } from '../lib/affinity.ts';
import {
  anthropicMessagesCountTokensTarget,
  COUNT_TOKENS_TARGET_REQUEST,
  COUNT_TOKENS_TARGET_RESPONSE,
} from '../lib/count-tokens.ts';
import {
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
} from '../lib/encode-http.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { anthropicMessagesCountTokensTarget } from '../lib/count-tokens.ts';

export const createAnthropicMessagesCountTokensEntry = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:native-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      shapeAnthropicMessagesCountTokensEgressStage,
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens')),
    ],
  });

  const translatedGeminiEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:anthropic-messages-count-tokens:gemini-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      applyAnthropicMessagesCountTokensGeminiRulesStage,
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens')),
    ],
  });

  const core = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('anthropicMessagesCountTokens', {
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createResolveAffinityStage('anthropicMessagesCountTokens', {
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesCountTokensTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createRunFailoverStage('anthropicMessagesCountTokens', {
        source: 'attemptTargets',
      }),
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: nativeEgress,
        geminiGenerateContent: translatedGeminiEgress,
      }),
    ],
  });

  const pipeline = gatewayHttpSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeAnthropicMessagesCountTokensHttpStage,
      createEnterCoreStage('anthropicMessagesCountTokens').to({ core }),
    ],
  });

  return compile(pipeline);
};
