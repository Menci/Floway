import { renderOperationErrorResponse } from '../../../common/index.ts';
import { createEncodeDualModeChatHttpStage } from '../../common/index.ts';
import {
  buildOpenAIResponsesJsonHeaders,
  buildOpenAIResponsesSseHeaders,
  createOpenAIResponsesCollector,
  createOpenAIResponsesSseHandlers,
  internalOpenAIResponsesErrorPayload,
  renderedOpenAIResponsesJsonError,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';

export const encodeOpenAIResponsesHttpStage = createEncodeDualModeChatHttpStage('openaiResponses', {
  name: 'gateway:openai-responses:encode-http',
  renderError: (headResult, error) => renderOperationErrorResponse(headResult, error, {
    wrapNonJson: wrapNonJsonOpenAIResponsesError,
  }),
  createCollector: (_head, dump) => createOpenAIResponsesCollector(dump),
  renderStreamError: cause => renderedOpenAIResponsesJsonError(502, internalOpenAIResponsesErrorPayload(cause)),
  createSseHandlers: (_req, producer) => createOpenAIResponsesSseHandlers(producer),
  jsonHeaders: buildOpenAIResponsesJsonHeaders,
  sseHeaders: buildOpenAIResponsesSseHeaders,
});
