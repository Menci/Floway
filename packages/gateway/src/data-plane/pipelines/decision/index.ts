import { decisionCoreSpace } from './space.ts';
import { createDecodeDecisionResponseStage } from './stages/decode-response.ts';
import { createParseDecisionHttpStage } from './stages/parse-http.ts';
import { recordDecisionMeteringStage } from './stages/record-metering.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createEnterCoreStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const encodeDecisionHttpStage = createEncodeScalarHttpStage('decision', {
  bodyEncoding: 'buffered',
});

export const createDecisionEntry = (
  sourceProtocol: DecisionProtocol,
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = decisionCoreSpace.compose(`gateway:decision:${sourceProtocol}:core`, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('decision', {
        kind: 'decision',
        supports: candidate =>
          candidate.model.endpoints.decision !== undefined
          && candidate.model.decisionTarget !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support decision.`),
      }),
      createRunFailoverStage('decision'),
      recordDecisionMeteringStage,
      createDecodeDecisionResponseStage(sourceProtocol),
      createDispatchUpstreamStage('decision', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'decision')),
    ],
  });

  return compile(gatewayHttpSpaces.decision.compose(`gateway:decision:${sourceProtocol}:http`, {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      encodeDecisionHttpStage,
      createEnterCoreStage('decision').to({ core }),
    ],
  }));
};
