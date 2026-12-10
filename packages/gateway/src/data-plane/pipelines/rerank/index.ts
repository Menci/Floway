import { rerankUsageSpace } from './space.ts';
import { createDecodeRerankResponseStage } from './stages/decode-response.ts';
import { createParseRerankHttpStage } from './stages/parse-http.ts';
import { recordRerankMeteringStage } from './stages/record-metering.ts';
import { resolveRerankCandidatesStage } from './stages/resolve-candidates.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  encodeBufferedHttpStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  modelRoutedSpace,
  outboundHttpHeadSpace,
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
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

export const createRerankEntry = (
  sourceProtocol: RerankSourceProtocol,
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = compose({
    name: `gateway:rerank:${sourceProtocol}:core`,
    spaces: [gatewayBodySpace, modelRoutedSpace, gatewayCandidatesSpace, protocolOpSpaces.rerank, rerankUsageSpace],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveRerankCandidatesStage,
      runFailoverStage,
      recordRerankMeteringStage,
      createDecodeRerankResponseStage(sourceProtocol),
      createDispatchUpstreamStage('rerank').to(buildUpstreamTargetsForOp(plugins, 'rerank')),
    ],
  });

  return compile(compose({
    name: `gateway:rerank:${sourceProtocol}:http`,
    spaces: [inboundHttpSpace, outboundHttpHeadSpace, modelRoutedSpace, protocolOpSpaces.rerank],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      encodeBufferedHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
