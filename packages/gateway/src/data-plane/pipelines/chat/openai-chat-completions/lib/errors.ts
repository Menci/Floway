import {
  openaiInternalErrorPayload,
  type ChatServeFailure,
  type InputErrorDetails,
} from '../../../common/lib/errors.ts';
import { openAIChatError, type LocalChatAnswer } from '../../common/lib/local-answer.ts';
import { toInternalDebugError } from '@floway-dev/upstream';

export const openaiChatCompletionsInputError = (error: InputErrorDetails): LocalChatAnswer =>
  openAIChatError(400, error.message, { param: error.param ?? 'messages', code: null });

export const openaiChatCompletionsRoutingError = (failure: ChatServeFailure): LocalChatAnswer => {
  switch (failure.kind) {
  case 'routing-unavailable':
    return openAIChatError(400, failure.message, { param: 'input', code: 'responses_item_routing_unavailable' });
  case 'model-missing':
    return openAIChatError(404, `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return openAIChatError(400, `Model ${failure.model} does not support the /chat/completions endpoint.`);
  }
};

export const openaiChatCompletionsPanicResponse = (error: unknown): Response =>
  Response.json(openaiInternalErrorPayload(toInternalDebugError(error)), { status: 502 });
