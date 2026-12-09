import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentCountTokensTargetStage } from './stages/route-target.ts';
import { shapeGeminiGenerateContentCountTokensAnthropicRequestStage } from './stages/shape-anthropic-request.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunChatFailoverStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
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
import { analyzeGeminiGenerateContentAffinity } from '../lib/affinity.ts';
import { geminiGenerateContentCountTokensTarget } from '../lib/count-tokens.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/encode-http.ts';
import { shapeGeminiGenerateContentEgressStage } from '../stages/shape-egress.ts';
import type { Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const encodeGeminiGenerateContentCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:gemini-generate-content-count-tokens:encode-http',
  wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
    status,
    text.trim() || 'Upstream token counting request failed.',
  ),
});

export const createGeminiGenerateContentCountTokensPipeline = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): Pipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:native-egress', {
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

  const translatedAnthropicEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:gemini-generate-content-count-tokens:anthropic-egress', {
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeGeminiGenerateContentCountTokensAnthropicRequestStage,
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
      ),
    ],
  });

  const core = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
      }),
      createResolveAffinityStage('geminiGenerateContentCountTokens', {
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createRunChatFailoverStage('geminiGenerateContentCountTokens'),
      routeGeminiGenerateContentCountTokensTargetStage.to({
        self: nativeEgress,
        anthropicMessages: translatedAnthropicEgress,
      }),
    ],
  });

  return gatewayHttpSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content-count-tokens:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentCountTokensHttpStage,
      encodeGeminiGenerateContentCountTokensHttpStage,
      enterCoreStage.to({ core }),
    ],
  });
};
