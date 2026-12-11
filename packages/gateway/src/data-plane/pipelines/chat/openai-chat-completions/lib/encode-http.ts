import {
  protocolError,
  renderOperationErrorResponse,
  wrapNonJsonApiError,
  type RenderedHttpError,
} from '../../../common/index.ts';
import type { Err } from '@floway-dev/pipeline';
import {
  openaiErrorBody,
  type OpenAIErrorBodyEx,
  type OpenAIErrorExtra,
} from '@floway-dev/protocols/common';
import type { TranslateInputError } from '@floway-dev/translate';
import type { OperationError } from '@floway-dev/upstream';

const openaiChatCompletionsGatewayError = (
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(status, openaiErrorBody(message, 'invalid_request_error', extra));

export const openaiChatCompletionsInputError = (
  error: TranslateInputError,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  openaiChatCompletionsGatewayError(400, error.message, {
    param: error.param ?? 'messages',
    code: null,
  });

export const openaiChatCompletionsMissingModelError = (
  modelId: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  openaiChatCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiChatCompletionsUnsupportedModelError = (
  modelId: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  openaiChatCompletionsGatewayError(400, `Model ${modelId} does not support the /chat/completions endpoint.`);

export const openaiChatCompletionsRoutingUnavailableError = (
  message: string,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  openaiChatCompletionsGatewayError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const renderOpenAIChatCompletionsError = (
  error: OperationError<unknown>,
): RenderedHttpError => renderOperationErrorResponse(error, {
  wrapNonJson: wrapNonJsonApiError,
});
