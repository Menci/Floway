import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
} from './dispatch.ts';
import {
  buildOpenAIResponsesSseHeaders,
  encodeOpenAIResponsesInitialSseFailure,
  formatOpenAIResponsesEarlyError,
  openaiResponsesKeepAliveFrame,
} from './lib/encode-http.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import {
  createEarlyStreamHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../common/index.ts';
import { openaiPanicResponse } from '../../common/lib/openai-errors.ts';
import { chatTranslationSpace } from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { openaiResponsesCompactEntry } from './compact/index.ts';
export { openaiResponsesWebSocketEntry } from './websocket/index.ts';

export const openaiResponsesEntry = {
  entry: compile(compose({
    name: 'gateway:openai-responses',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesHttpStage,
      createEarlyStreamHttpStage({
        name: 'gateway:openai-responses:early-stream',
        protocol: 'openaiResponses',
        sseHeaders: () => buildOpenAIResponsesSseHeaders({ headers: [] }),
        keepAliveFrame: producer => openaiResponsesKeepAliveFrame(producer.services.auth.clientSettings),
        formatErrorFrames: formatOpenAIResponsesEarlyError,
        onPanic: (panic, producer) => encodeOpenAIResponsesInitialSseFailure(panic, producer.services.dump),
        panicLogMessage: 'OpenAI Responses streaming panic',
      }),
      encodeOpenAIResponsesHttpStage,
      manageOpenAIResponsesHttpSessionStage,
      ...openaiResponsesRoutingStages(),
      openaiResponsesDispatchTail,
    ],
  })),
  panicResponse: openaiPanicResponse,
};
