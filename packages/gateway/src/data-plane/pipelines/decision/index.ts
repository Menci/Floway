import { decisionUsageSpace } from './space.ts';
import { createDecodeDecisionResponseStage } from './stages/decode-response.ts';
import { createParseDecisionHttpStage } from './stages/parse-http.ts';
import { recordDecisionMeteringStage } from './stages/record-metering.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createResolveCandidatesStage,
  encodeBufferedHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  localApiError,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

export const createDecisionEntry = (
  sourceProtocol: DecisionProtocol,
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> =>
  compile(compose({
    name: `gateway:decision:${sourceProtocol}`,
    spaces: [gatewaySpace, protocolOpSpaces.decision, decisionUsageSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      encodeBufferedHttpStage,
      createResolveCandidatesStage({
        kind: 'decision',
        supports: candidate =>
          candidate.model.endpoints.decision !== undefined
          && candidate.model.decisionTarget !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support decision.`),
      }),
      runFailoverStage,
      recordDecisionMeteringStage,
      createDecodeDecisionResponseStage(sourceProtocol),
      createDispatchUpstreamStage('decision').to(buildUpstreamTargetsForOp(plugins, 'decision')),
    ],
  }));
