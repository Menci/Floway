import { executeLocalAlphaSearchStage } from './stages/execute-local-search.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { prepareAlphaSearchPassthroughStage } from './stages/prepare-passthrough.ts';
import { routeAlphaSearchStage } from './stages/route-search.ts';
import {
  compileGatewayPipeline,
  createDispatchUpstreamStage,
  createEncodeBufferedHttpStage,
  defineHttpRouteEntry,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  wrapNonJsonApiError,
} from '../../common/lib/openai-errors.ts';
import { compose, optional, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const GATEWAY_ALPHA_SEARCH_CORE_REQUEST = {
  'inbound.http.headers': required,
  payload: required,
} as const;

const ALPHA_SEARCH_PASSTHROUGH_RESPONSE = {
  ...GATEWAY_CORE_RESPONSE,
  'outbound.http.dialStartedAt': optional,
} as const;

const alphaSearchPassthroughBranch = compose({
  name: 'gateway:alpha-search:passthrough',
  spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
  request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
  response: ALPHA_SEARCH_PASSTHROUGH_RESPONSE,
  stages: [
    prepareAlphaSearchPassthroughStage,
    runFailoverStage,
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

export const getAlphaSearchSubRequestEntry = () =>
  compileGatewayPipeline(alphaSearchPassthroughBranch);

export const alphaSearchEntry = defineHttpRouteEntry(
  compose({
    name: 'gateway:alpha-search',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      createEncodeBufferedHttpStage({
        name: 'gateway:alpha-search:encode-http',
        wrapNonJson: wrapNonJsonApiError,
      }),
      routeAlphaSearchStage.to({
        passthrough: alphaSearchPassthroughBranch,
        local: alphaSearchLocalBranch,
      }),
    ],
  }),
  openaiPanicResponse,
);
