import { encodeAlphaSearchHttpStage } from './stages/encode-http.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { resolveAlphaSearchSubRequestStage } from './stages/resolve-sub-request.ts';
import { routeAlphaSearchStage } from './stages/route-search.ts';
import {
  createDispatchUpstreamStage,
  GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import { compile, compose, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { alphaSearchRequestSchema } from './lib/schema.ts';

const createAlphaSearchDispatch = () =>
  compose({
    name: 'gateway:alpha-search:dispatch',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: {
      'inbound.http.headers': required,
      candidates: required,
      payload: required,
    },
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      runFailoverStage,
      createDispatchUpstreamStage('alphaSearch'),
    ],
  });

export const createAlphaSearchSubRequestEntry = () =>
  compile(compose({
    name: 'gateway:alpha-search:sub-request',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveAlphaSearchSubRequestStage,
      createAlphaSearchDispatch(),
    ],
  }));

export const createAlphaSearchEntry = () =>
  compile(compose({
    name: 'gateway:alpha-search',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeAlphaSearchHttpStage,
      routeAlphaSearchStage,
      createAlphaSearchDispatch(),
    ],
  }));
