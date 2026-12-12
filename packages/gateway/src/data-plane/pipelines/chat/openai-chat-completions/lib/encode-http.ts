import { localApiError } from '../../../common/lib/openai-errors.ts';
import type { Err } from '@floway-dev/pipeline';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import type { TranslateInputError } from '@floway-dev/translate';
import type { OperationError } from '@floway-dev/upstream';

export const openaiChatCompletionsInputError = (
  error: TranslateInputError,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  localApiError(400, error.message, {
    param: error.param ?? 'messages',
    code: null,
  });

export const openaiChatCompletionsMissingModelError = (
  modelId: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  localApiError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiChatCompletionsUnsupportedModelError = (
  modelId: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  localApiError(400, `Model ${modelId} does not support the /chat/completions endpoint.`);

export const openaiChatCompletionsRoutingUnavailableError = (
  message: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  localApiError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });
