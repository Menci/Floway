import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from './dispatch.ts';
import { operationErrorToOpenAIResponsesErrorEvent } from './lib/errors.ts';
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

// Only `input` carries large conversation history / media leaves that stay
// lazy through session storage and upstream dispatch; top-level request
// defaults (`instructions`, `tools`, `metadata`, etc.) are echoed verbatim by
// `completeResponseResource` into synchronous client JSON frames.
const OPENAI_RESPONSES_SPILL_ROOT_KEYS: ReadonlySet<string> = new Set(['input']);

export const openaiResponsesRoute = defineHttpRoute(
  compose({
    name: 'gateway:openai-responses',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiResponses,
      chatTranslationSpace,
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
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      serializeOpenAIResponsesStreamItemsStage,
      openaiResponsesDispatchTail,
    ],
  }),
  renderOpenAIHostError,
  { inboundJsonSpill: { allowedRootKeys: OPENAI_RESPONSES_SPILL_ROOT_KEYS } },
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
  { inboundJsonSpill: { allowedRootKeys: OPENAI_RESPONSES_SPILL_ROOT_KEYS } },
);
