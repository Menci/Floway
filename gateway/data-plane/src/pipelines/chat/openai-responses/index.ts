import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from './dispatch.ts';
import { completeOpenAIResponsesResourceStage } from './stages/complete-response-resource.ts';
import { encodeOpenAIResponsesCompactHttpStage } from './stages/encode-compact-http.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-compact-http.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import {
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import { renderOpenAIHostError } from '../../common/lib/openai-errors.ts';
import {
  chatStreamSpace,
  chatTranslationSpace,
} from '../common/index.ts';
import { compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiResponsesRoute = defineHttpRoute(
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
      encodeOpenAIResponsesHttpStage,
      completeOpenAIResponsesResourceStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      serializeOpenAIResponsesStreamItemsStage,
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
      encodeOpenAIResponsesCompactHttpStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages('gateway:openai-responses-compact'),
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIHostError,
);
