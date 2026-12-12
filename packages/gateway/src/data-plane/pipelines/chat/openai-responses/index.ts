import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
} from './dispatch.ts';
import {
  encodeOpenAIResponsesHttpStage,
  openaiResponsesEarlyStream,
} from './stages/encode-http.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import {
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import { openaiPanicResponse } from '../../common/lib/openai-errors.ts';
import {
  chatStreamSpace,
  chatTranslationSpace,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { openaiResponsesCompactEntry } from './compact/index.ts';
export { openaiResponsesWebSocketEntry } from './websocket/index.ts';

export const openaiResponsesEntry = {
  entry: compile(compose({
    name: 'gateway:openai-responses',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses, chatStreamSpace, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      encodeOpenAIResponsesHttpStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      openaiResponsesDispatchTail,
    ],
  })),
  panicResponse: openaiPanicResponse,
  earlyStream: openaiResponsesEarlyStream,
};
