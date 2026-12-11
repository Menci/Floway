import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import {
  geminiGenerateContentCountTokensTarget,
  routeGeminiGenerateContentCountTokensTargetStage,
} from './stages/route-target.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  CHAT_EGRESS_REQUEST,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  type ChatCountTokensEgressPipelines,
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
import { shapeGeminiGenerateContentEgressStage } from '../stages/shape-egress.ts';
import { compose, required } from '@floway-dev/pipeline';
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

const encodeGeminiGenerateContentCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:gemini-generate-content-count-tokens:encode-http',
  wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
    status,
    text.trim() || 'Upstream token counting request failed.',
  ),
});

export const createGeminiGenerateContentCountTokensEgress = () =>
  compose({
    name: 'gateway:gemini-generate-content-count-tokens:egress',
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: CHAT_EGRESS_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createRecordMeteringStage('geminiGenerateContentCountTokens', {
        operation: 'chat',
      }),
      shapeGeminiGenerateContentEgressStage,
      createDispatchUpstreamStage('geminiGenerateContentCountTokens'),
    ],
  });

export const createGeminiGenerateContentCountTokensPipeline = (
  countTokensEgresses: ChatCountTokensEgressPipelines,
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
        self: countTokensEgresses.geminiGenerateContent,
        anthropicMessages: countTokensEgresses.anthropicMessages,
      }),
    ],
  });
