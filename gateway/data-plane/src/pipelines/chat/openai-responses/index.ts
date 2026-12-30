import {
  createInboundEarlyStreamStage,
  createReadHttpRequestStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from './dispatch.ts';
import {
  operationErrorToOpenAIResponsesErrorEvent,
  renderOpenAIResponsesHostError,
} from './lib/errors.ts';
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
import { compose } from '@floway-dev/pipeline';
import { OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA } from '@floway-dev/protocols/openai-responses';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiResponsesRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-responses',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      createReadHttpRequestStage(OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA),
      parseOpenAIResponsesHttpStage,
      ...anchors.afterParse,
      encodeOpenAIResponsesResponseStage,
      createInboundEarlyStreamStage('openaiResponses', {
        toErrorEvent: operationErrorToOpenAIResponsesErrorEvent,
      }),
      collectOpenAIResponsesStreamStage,
      completeOpenAIResponsesResourceStage,
      manageOpenAIResponsesHttpSessionStage,
      serializeOpenAIResponsesStreamItemsStage,
      ...openaiResponsesRoutingStages(anchors),
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIResponsesHostError,
);

export { openaiResponsesInputTokensRoute } from './input-tokens/index.ts';

export const openaiResponsesCompactRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-responses-compact',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      createReadHttpRequestStage(OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA),
      parseOpenAIResponsesCompactHttpStage,
      ...anchors.afterParse,
      encodeOpenAIResponsesCompactResponseStage,
      collectOpenAIResponsesCompactStreamStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(anchors, 'gateway:openai-responses-compact'),
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIResponsesHostError,
);
