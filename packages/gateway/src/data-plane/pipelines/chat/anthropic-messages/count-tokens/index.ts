import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesCountTokensTargetStage } from './stages/route-target.ts';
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
import { shapeGeminiGenerateContentEgressStage } from '../../gemini-generate-content/stages/shape-egress.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from '../lib/affinity.ts';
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
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

const encodeAnthropicMessagesCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-http',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

export const createAnthropicMessagesCountTokensEntry = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const nativeEgress = compose({
    name: 'gateway:anthropic-messages-count-tokens:native-egress',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      shapeAnthropicMessagesEgressStage,
      createDispatchUpstreamStage('anthropicMessagesCountTokens').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
      ),
    ],
  });

  const translatedGeminiEgress = compose({
    name: 'gateway:anthropic-messages-count-tokens:translated-gemini-egress',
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

  return compile(compose({
    name: 'gateway:anthropic-messages-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeAnthropicMessagesCountTokensHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createUnwrapAffinityStage('anthropicMessagesCountTokens', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessagesCountTokens', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: nativeEgress,
        geminiGenerateContent: translatedGeminiEgress,
      }),
    ],
  }));
};
