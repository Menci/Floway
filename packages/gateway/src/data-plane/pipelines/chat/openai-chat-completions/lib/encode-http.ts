import {
  protocolErrorResponse,
  renderOperationErrorResponse,
  type RenderedHttpError,
} from '../../../common/index.ts';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { TranslateInputError } from '@floway-dev/translate';
import type {
  OperationError,
  OperationErrorResponse,
} from '@floway-dev/upstream';

export const openaiChatCompletionsGatewayError = (
  status: number,
  message: string,
  extra?: { readonly param: string; readonly code: string | null },
): OperationErrorResponse<OpenAIErrorBody> => protocolErrorResponse(
  status,
  {
    error: {
      message,
      type: 'invalid_request_error',
      ...extra,
    },
  },
);

export const openaiChatCompletionsInputError = (
  error: TranslateInputError,
): OperationErrorResponse<OpenAIErrorBody> =>
  openaiChatCompletionsGatewayError(400, error.message, {
    param: error.param ?? 'messages',
    code: null,
  });

export const openaiChatCompletionsMissingModelError = (
  modelId: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  openaiChatCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiChatCompletionsUnsupportedModelError = (
  modelId: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  openaiChatCompletionsGatewayError(400, `Model ${modelId} does not support the /chat/completions endpoint.`);

export const openaiChatCompletionsRoutingUnavailableError = (
  message: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  openaiChatCompletionsGatewayError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const renderOpenAIChatCompletionsError = (
  error: OperationError<unknown>,
): RenderedHttpError => renderOperationErrorResponse(error, {
  wrapNonJson: (text, status) => ({
    error: {
      message: text.trim() || `Upstream returned HTTP ${status}.`,
      type: 'api_error',
    },
  }),
});
