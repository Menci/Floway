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
  GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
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
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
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
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> =>
  compile(compose({
    name: 'gateway:alpha-search',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeAlphaSearchHttpStage,
      routeAlphaSearchStage,
      runFailoverStage,
      createDispatchUpstreamStage('alphaSearch').to(
        buildUpstreamTargetsForOp(plugins, 'alphaSearch'),
      ),
    ],
  }));
