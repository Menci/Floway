import {
  ALPHA_SEARCH_CORE_REQUEST,
  type AlphaSearchSubRequestInput,
  type AlphaSearchSubRequestOutput,
} from './lib/schema.ts';
import { encodeAlphaSearchHttpStage } from './stages/encode-http.ts';
import { enterAlphaSearchCoreStage } from './stages/enter-core.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { resolveAlphaSearchSubRequestStage } from './stages/resolve-sub-request.ts';
import { routeAlphaSearchCoreStage } from './stages/route-search.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRunFailoverStage,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export {
  alphaSearchRequestSchema,
  type AlphaSearchSubRequestInput,
  type AlphaSearchSubRequestOutput,
} from './lib/schema.ts';

export const createAlphaSearchSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<AlphaSearchSubRequestInput, AlphaSearchSubRequestOutput, GatewayServices> =>
  compile(gatewayCoreSpaces.alphaSearch.compose('gateway:alpha-search:sub-request', {
    request: ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveAlphaSearchSubRequestStage,
      createRunFailoverStage('alphaSearch'),
      createDispatchUpstreamStage('alphaSearch').to(
        buildUpstreamTargetsForOp(plugins, 'alphaSearch'),
      ),
    ],
  }));

export const createAlphaSearchEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = gatewayCoreSpaces.alphaSearch.compose('gateway:alpha-search:core', {
    request: ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      routeAlphaSearchCoreStage,
      createRunFailoverStage('alphaSearch'),
      createDispatchUpstreamStage('alphaSearch').to(
        buildUpstreamTargetsForOp(plugins, 'alphaSearch'),
      ),
    ],
  });

  return compile(gatewayHttpSpaces.alphaSearch.compose('gateway:alpha-search:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeAlphaSearchHttpStage,
      enterAlphaSearchCoreStage.to({ core }),
    ],
  }));
};
