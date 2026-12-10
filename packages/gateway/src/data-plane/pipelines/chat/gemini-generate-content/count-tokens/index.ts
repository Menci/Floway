import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentCountTokensTargetStage } from './stages/route-target.ts';
import { shapeGeminiGenerateContentCountTokensAnthropicEgressStage } from './stages/shape-anthropic-egress.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from '../lib/affinity.ts';
import { geminiGenerateContentCountTokensTarget } from '../lib/count-tokens.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/encode-http.ts';
import { shapeGeminiGenerateContentEgressStage } from '../stages/shape-egress.ts';
import { compose, type Pipeline } from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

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
  const nativeEgress = compose({
    name: 'gateway:gemini-generate-content-count-tokens:native-egress',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      shapeGeminiGenerateContentEgressStage,
      createDispatchUpstreamStage('geminiGenerateContentCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens'),
      ),
    ],
  });

  const translatedAnthropicEgress = compose({
    name: 'gateway:gemini-generate-content-count-tokens:translated-anthropic-egress',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      shapeGeminiGenerateContentCountTokensAnthropicEgressStage,
      createDispatchUpstreamStage('anthropicMessagesCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
      ),
    ],
  });

  return compose({
    name: 'gateway:gemini-generate-content-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentCountTokensHttpStage,
      encodeGeminiGenerateContentCountTokensHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
      }),
      createUnwrapAffinityStage('geminiGenerateContentCountTokens', {
        unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('geminiGenerateContentCountTokens', {
        project: projectGeminiGenerateContentAffinityIngress,
      }),
      routeGeminiGenerateContentCountTokensTargetStage.to({
        self: nativeEgress,
        anthropicMessages: translatedAnthropicEgress,
      }),
    ],
  });
};
