import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import {
  geminiGenerateContentCountTokensTargetPicker,
  routeGeminiGenerateContentCountTokensTargetStage,
} from './stages/route-target.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  CHAT_TARGET_REQUEST,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  type ChatCountTokensTargetPipelines,
} from '../../common/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from '../lib/affinity.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/encode-http.ts';
import { shapeGeminiGenerateContentRequestStage } from '../stages/shape-request.ts';
import { compose, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const encodeGeminiGenerateContentCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:gemini-generate-content-count-tokens:encode-http',
  wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
    status,
    text.trim() || 'Upstream token counting request failed.',
  ),
});

export const createGeminiGenerateContentCountTokensTarget = () =>
  compose({
    name: 'gateway:gemini-generate-content-count-tokens:target',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: CHAT_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      shapeGeminiGenerateContentRequestStage,
      createDispatchUpstreamStage('geminiGenerateContentCountTokens'),
    ],
  });

export const createGeminiGenerateContentCountTokensPipeline = (
  countTokensTargets: ChatCountTokensTargetPipelines,
) =>
  compose({
    name: 'gateway:gemini-generate-content-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: {
      'inbound.http.headers': required,
      'inbound.http.body': required,
      modelId: required,
    },
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseGeminiGenerateContentCountTokensHttpStage,
      encodeGeminiGenerateContentCountTokensHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTargetPicker.canServe(candidate.model.endpoints),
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
        self: countTokensTargets.geminiGenerateContent,
        anthropicMessages: countTokensTargets.anthropicMessages,
      }),
    ],
  });
