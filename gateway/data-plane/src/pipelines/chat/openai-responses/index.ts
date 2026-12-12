import {
  createOpenAIResponsesDispatchTail,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from './dispatch.ts';
import {
  collectOpenAIResponsesCompactStreamStage,
  collectOpenAIResponsesStreamStage,
} from './stages/collect-stream.ts';
import { completeOpenAIResponsesResourceStage } from './stages/complete-response-resource.ts';
import {
  encodeOpenAIResponsesCompactResponseStage,
  encodeOpenAIResponsesResponseStage,
} from './stages/encode-protocol-response.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-compact-http.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import {
  compileHostedToolSubRequests,
  type HostedToolSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
import {
  compileHttpRoute,
  defineHttpRoute,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  type CompiledGatewayHttpRoute,
  type GatewayHttpRoute,
} from '../../common/index.ts';
import { renderOpenAIHostError } from '../../common/lib/openai-errors.ts';
import {
  chatStreamSpace,
  chatTranslationSpace,
} from '../common/index.ts';
import { compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { compileHostedToolSubRequests, type HostedToolSubRequestEntries } from './stages/run-hosted-tools/index.ts';
export { compileOpenAIResponsesWebSocketEntry } from './websocket/index.ts';

export const createOpenAIResponsesRoute = (
  subRequests: HostedToolSubRequestEntries,
): GatewayHttpRoute => defineHttpRoute(
  compose({
    name: 'gateway:openai-responses',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
      chatStreamSpace,
      chatTranslationSpace,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeHttpStage,
      encodeOpenAIResponsesResponseStage,
      collectOpenAIResponsesStreamStage,
      completeOpenAIResponsesResourceStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      serializeOpenAIResponsesStreamItemsStage,
      createOpenAIResponsesDispatchTail(subRequests),
    ],
  }),
  renderOpenAIHostError,
);

export const compileOpenAIResponsesRoute = (
  subRequests: HostedToolSubRequestEntries = compileHostedToolSubRequests(),
): CompiledGatewayHttpRoute => compileHttpRoute(createOpenAIResponsesRoute(subRequests));

export const createOpenAIResponsesCompactRoute = (
  subRequests: HostedToolSubRequestEntries,
): GatewayHttpRoute => defineHttpRoute(
  compose({
    name: 'gateway:openai-responses-compact',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
      chatTranslationSpace,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesCompactHttpStage,
      encodeHttpStage,
      encodeOpenAIResponsesCompactResponseStage,
      collectOpenAIResponsesCompactStreamStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages('gateway:openai-responses-compact'),
      createOpenAIResponsesDispatchTail(subRequests),
    ],
  }),
  renderOpenAIHostError,
);

export const compileOpenAIResponsesCompactRoute = (
  subRequests: HostedToolSubRequestEntries = compileHostedToolSubRequests(),
): CompiledGatewayHttpRoute => compileHttpRoute(createOpenAIResponsesCompactRoute(subRequests));
