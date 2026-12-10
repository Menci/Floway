import type {
  AlphaSearchSubRequestInput,
  AlphaSearchSubRequestOutput,
} from './lib/schema.ts';
import { encodeAlphaSearchHttpStage } from './stages/encode-http.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { resolveAlphaSearchSubRequestStage } from './stages/resolve-sub-request.ts';
import { routeAlphaSearchStage } from './stages/route-search.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  enterCoreStage,
  GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  outboundHttpHeadSpace,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

export {
  alphaSearchRequestSchema,
  type AlphaSearchSubRequestInput,
  type AlphaSearchSubRequestOutput,
} from './lib/schema.ts';

export const createAlphaSearchSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<AlphaSearchSubRequestInput, AlphaSearchSubRequestOutput, GatewayServices> =>
  compile(compose({
    name: 'gateway:alpha-search:sub-request',
    spaces: [gatewayBodySpace, gatewayCandidatesSpace, protocolOpSpaces.alphaSearch],
    request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveAlphaSearchSubRequestStage,
      runFailoverStage,
      createDispatchUpstreamStage('alphaSearch').to(
        buildUpstreamTargetsForOp(plugins, 'alphaSearch'),
      ),
    ],
  }));

export const createAlphaSearchEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = compose({
    name: 'gateway:alpha-search:core',
    spaces: [gatewayBodySpace, gatewayCandidatesSpace, protocolOpSpaces.alphaSearch],
    request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      routeAlphaSearchStage,
      runFailoverStage,
      createDispatchUpstreamStage('alphaSearch').to(
        buildUpstreamTargetsForOp(plugins, 'alphaSearch'),
      ),
    ],
  });

  return compile(compose({
    name: 'gateway:alpha-search:http',
    spaces: [inboundHttpSpace, outboundHttpHeadSpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeAlphaSearchHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
