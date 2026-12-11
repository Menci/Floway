import { executeLocalAlphaSearchStage } from './stages/execute-local-search.ts';
import { parseAlphaSearchHttpStage } from './stages/parse-http.ts';
import { prepareAlphaSearchPassthroughStage } from './stages/prepare-passthrough.ts';
import { routeAlphaSearchStage } from './stages/route-search.ts';
import {
  createDispatchUpstreamStage,
  encodeBufferedHttpStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  runFailoverStage,
} from '../../common/index.ts';
import { compile, compose, defineStep, optional, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const GATEWAY_ALPHA_SEARCH_CORE_REQUEST = {
  'inbound.http.headers': required,
  payload: required,
} as const;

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

const createAlphaSearchPassthroughBranch = () =>
  compose({
    name: 'gateway:alpha-search:passthrough',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: GATEWAY_ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      prepareAlphaSearchPassthroughStage,
      runFailoverStage,
      discardAlphaSearchDialStartedAtStage,
      createDispatchUpstreamStage('alphaSearch', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('alphaSearch'),
      }),
    ],
  });

const createAlphaSearchLocalBranch = () =>
  compose({
    name: 'gateway:alpha-search:local',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: { payload: required },
    response: GATEWAY_CORE_RESPONSE,
    stages: [executeLocalAlphaSearchStage],
  });

export const createAlphaSearchSubRequestEntry = () =>
  compile(createAlphaSearchPassthroughBranch());

export const createAlphaSearchEntry = () => ({
  entry: compile(compose({
    name: 'gateway:alpha-search',
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeBufferedHttpStage,
      routeAlphaSearchStage.to({
        passthrough: createAlphaSearchPassthroughBranch(),
        local: createAlphaSearchLocalBranch(),
      }),
    ],
  })),
  panicResponse: openaiPanicResponse,
});
