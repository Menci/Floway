import {
  openaiResponsesDispatchTail,
  openaiResponsesGenerateRoutingStages,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from './dispatch.ts';
import { operationErrorToOpenAIResponsesErrorEvent } from './lib/errors.ts';
import { openaiResponsesSessionSpace } from './lib/session/link.ts';
import {
  collectOpenAIResponsesCompactStreamStage,
  collectOpenAIResponsesStreamStage,
} from './stages/collect-stream.ts';
import { completeOpenAIResponsesResourceStage } from './stages/complete-response-resource.ts';
import {
  encodeOpenAIResponsesCompactResponseStage,
  encodeOpenAIResponsesResponseStage,
} from './stages/encode-protocol-response.ts';
import {
  manageOpenAIResponsesDeferredHttpSessionStage,
  manageOpenAIResponsesHttpSessionStage,
} from './stages/manage-session.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-compact-http.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { resolveOpenAIResponsesDeferredHistoryStage } from './stages/resolve-deferred-history.ts';
import {
  createInboundEarlyStreamStage,
  defineHttpRoute,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import { renderOpenAIHostError } from '../../common/lib/openai-errors.ts';
import { chatTranslationSpace } from '../common/index.ts';
import { compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiResponsesRoute = defineHttpRoute(
  compose({
    name: 'gateway:openai-responses',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
      chatTranslationSpace,
      openaiResponsesSessionSpace,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeHttpStage,
      encodeOpenAIResponsesResponseStage,
      createInboundEarlyStreamStage('openaiResponses', {
        toErrorEvent: operationErrorToOpenAIResponsesErrorEvent,
      }),
      collectOpenAIResponsesStreamStage,
      completeOpenAIResponsesResourceStage,
      manageOpenAIResponsesDeferredHttpSessionStage,
      ...openaiResponsesGenerateRoutingStages(),
      serializeOpenAIResponsesStreamItemsStage,
      resolveOpenAIResponsesDeferredHistoryStage,
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIHostError,
);

export const openaiResponsesCompactRoute = defineHttpRoute(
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
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIHostError,
);
