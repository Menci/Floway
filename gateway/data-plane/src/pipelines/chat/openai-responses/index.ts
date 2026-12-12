import {
  createOpenAIResponsesDispatchTail,
  openaiResponsesRoutingStages,
} from './dispatch.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import {
  compileHostedToolSubRequests,
  type HostedToolSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
import {
  compileHttpRoute,
  defineHttpRoute,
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

export { compileOpenAIResponsesCompactRoute, createOpenAIResponsesCompactRoute } from './compact/index.ts';
export { compileHostedToolSubRequests, type HostedToolSubRequestEntries } from './stages/run-hosted-tools/index.ts';
export { compileOpenAIResponsesWebSocketEntry } from './websocket/index.ts';

export const createOpenAIResponsesRoute = (
  subRequests: HostedToolSubRequestEntries,
): GatewayHttpRoute => defineHttpRoute(
  compose({
    name: 'gateway:openai-responses',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses, chatStreamSpace, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      createOpenAIResponsesDispatchTail(subRequests),
    ],
  }),
  renderOpenAIHostError,
);

export const compileOpenAIResponsesRoute = (
  subRequests: HostedToolSubRequestEntries = compileHostedToolSubRequests(),
): CompiledGatewayHttpRoute => compileHttpRoute(createOpenAIResponsesRoute(subRequests));
