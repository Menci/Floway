import { rerankCoreSpace } from './space.ts';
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
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const createRerankEntry = (
  sourceProtocol: RerankSourceProtocol,
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = rerankCoreSpace.compose(`gateway:rerank:${sourceProtocol}:core`, {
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

  return compile(gatewayHttpSpaces.rerank.compose(`gateway:rerank:${sourceProtocol}:http`, {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      encodeBufferedHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
