import {
  inputErrorFields,
  type ChatServeFailure,
  type InputErrorDetails,
} from '../../../common/lib/errors.ts';
import { localChatAnswer, type LocalChatAnswer } from '../../common/lib/local-answer.ts';
import { generateAnthropicId } from '@floway-dev/protocols/anthropic-messages';
import { internalDebugErrorFields, toInternalDebugError } from '@floway-dev/upstream';

export const anthropicMessagesDebugError = (cause: unknown, type?: string) => {
  const error = toInternalDebugError(cause);
  return {
    type: 'error' as const,
    error: {
      type: type ?? error.type,
      message: error.message,
      provider_specific_fields: internalDebugErrorFields(error),
    },
  };
};

const anthropicError = (
  status: number,
  type: string,
  message: string,
  extension?: Record<string, unknown>,
): LocalChatAnswer => localChatAnswer(status, {
  type: 'error',
  error: {
    type,
    message,
    ...(extension === undefined ? {} : { provider_specific_fields: extension }),
  },
  request_id: generateAnthropicId('req'),
});

export const anthropicMessagesInputError = (error: InputErrorDetails): LocalChatAnswer =>
  anthropicError(400, 'invalid_request_error', error.message, inputErrorFields(error));

export const anthropicMessagesRoutingError = (
  failure: ChatServeFailure,
  endpoint: 'generate' | 'countTokens' = 'generate',
): LocalChatAnswer => {
  const endpointPath = endpoint === 'countTokens' ? '/messages/count_tokens' : '/messages';
  switch (failure.kind) {
  case 'routing-unavailable':
    return anthropicError(400, 'invalid_request_error', failure.message);
  case 'model-missing':
    return anthropicError(404, 'not_found_error', `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return anthropicError(400, 'invalid_request_error', `Model ${failure.model} does not support the ${endpointPath} endpoint.`);
  }
};

export const anthropicMessagesPanicResponse = (error: unknown): Response =>
  Response.json(anthropicMessagesDebugError(error), { status: 502 });
