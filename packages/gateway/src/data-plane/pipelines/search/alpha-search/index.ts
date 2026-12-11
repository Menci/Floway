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
import { compile, compose, defineStep, optional, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { alphaSearchRequestSchema } from './lib/schema.ts';

// `alphaSearch` is an unmetered passthrough op with no `record-metering` stage;
// consume `outbound.http.dialStartedAt` at its dispatch boundary.
const discardAlphaSearchDialStartedAtStage = defineStep({
  name: 'gateway:alpha-search:discard-dial-started-at',
  response: {
    needs: {
      'outbound.http.dialStartedAt': optional<number>(),
    },
    consumes: ['outbound.http.dialStartedAt'],
  },
  execute: async (req, scope) => {
    const { 'outbound.http.dialStartedAt': _consumed, ...rest } = await scope.next(req);
    return rest;
  },
});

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
      discardAlphaSearchDialStartedAtStage,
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
