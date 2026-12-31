import {
  createDispatchUpstreamStage,
  createEncodeProtocolResponseStage,
  createRetainOnClientDisconnectStage,
  defineHttpRoute,
  EMPTY_ROUTE_PLUGIN_ANCHORS,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
  type RoutePluginAnchors,
} from '../../common/index.ts';
import {
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
  wrapNonJsonApiError,
} from '../../common/lib/openai-errors.ts';
import { executeLocalAlphaSearchStage } from './stages/execute-local-search.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { prepareAlphaSearchPassthroughStage } from './stages/prepare-passthrough.ts';
import { routeAlphaSearchStage } from './stages/route-search.ts';
import { compose, optional, required } from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import { protocolOpSpaces } from '@floway-dev/upstream';

const GATEWAY_ALPHA_SEARCH_CORE_REQUEST = {
  'inbound.http.headers': required,
  payload: required,
} as const;

const ALPHA_SEARCH_PASSTHROUGH_RESPONSE = {
  ...GATEWAY_CORE_RESPONSE,
  'outbound.dialStartedAt': optional,
} as const;

const buildAlphaSearchPassthroughBranch = (
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
) => compose({
  name: 'gateway:alpha-search:passthrough',
  spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
  request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
  response: ALPHA_SEARCH_PASSTHROUGH_RESPONSE,
  stages: [
    prepareAlphaSearchPassthroughStage,
    ...anchors.afterRouting,
    runFailoverStage,
    ...anchors.perAttempt,
    createRetainOnClientDisconnectStage('alphaSearch'),
    createDispatchUpstreamStage('alphaSearch', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('alphaSearch'),
    }),
  ],
});

const alphaSearchLocalBranch = compose({
  name: 'gateway:alpha-search:local',
  spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
  request: { payload: required },
  response: GATEWAY_CORE_RESPONSE,
  stages: [executeLocalAlphaSearchStage],
});

export const alphaSearchSubRequestPipeline = buildAlphaSearchPassthroughBranch(
  EMPTY_ROUTE_PLUGIN_ANCHORS,
);

export const alphaSearchRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:alpha-search',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseAlphaSearchHttpStage,
      ...anchors.afterParse,
      createEncodeProtocolResponseStage({
        name: 'gateway:alpha-search:encode-protocol-response',
        wrapNonJson: wrapNonJsonApiError,
        encodeScalar: (body: BufferedHttpBody) => body,
      }),
      routeAlphaSearchStage.to({
        passthrough: buildAlphaSearchPassthroughBranch(anchors),
        local: alphaSearchLocalBranch,
      }),
    ],
  }),
  renderOpenAIHostError,
);
