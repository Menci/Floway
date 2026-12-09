import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesCountTokensTargetStage } from './stages/route-target.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  enterCoreStage,
  GATEWAY_ANTHROPIC_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createResolveAffinityStage,
} from '../../common/index.ts';
import { shapeGeminiGenerateContentEgressStage } from '../../gemini-generate-content/stages/shape-egress.ts';
import { analyzeAnthropicMessagesAffinity } from '../lib/affinity.ts';
import { anthropicMessagesCountTokensTarget } from '../lib/count-tokens.ts';
import {
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  wrapNonJsonAnthropicMessagesError,
} from '../lib/encode-http.ts';
import { shapeAnthropicMessagesEgressStage } from '../stages/shape-egress.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const encodeAnthropicMessagesCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-http',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

export const createAnthropicMessagesCountTokensEntry = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:native-egress', {
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeAnthropicMessagesEgressStage,
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
      ),
    ],
  });

  const translatedGeminiEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:anthropic-messages-count-tokens:gemini-egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeGeminiGenerateContentEgressStage,
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens'),
      ),
    ],
  });

  const core = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:core', {
    request: GATEWAY_ANTHROPIC_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createResolveAffinityStage('anthropicMessagesCountTokens', {
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createRunChatFailoverStage('anthropicMessagesCountTokens'),
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: nativeEgress,
        geminiGenerateContent: translatedGeminiEgress,
      }),
    ],
  });

  const pipeline = gatewayHttpSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages-count-tokens:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeAnthropicMessagesCountTokensHttpStage,
      enterCoreStage.to({ core }),
    ],
  });

  return compile(pipeline);
};
