import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonErrorHttpResponse,
  protocolErrorResponse,
  renderOperationErrorResponse,
  type InboundHttpResponse,
  type RenderedHttpError,
} from '../../../common/index.ts';
import type { Result } from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { TranslateInputError } from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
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

export const openaiChatCompletionsPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, openaiInternalErrorPayload(toInternalDebugError(error)));

export const renderOpenAIChatCompletionsError = (
  headResult: Result<HttpResponseHead, HttpTransportFailure>,
  error: OperationError<unknown>,
): RenderedHttpError => renderOperationErrorResponse(headResult, error, {
  wrapNonJson: (text, status) => ({
    error: {
      message: text.trim() || `Upstream returned HTTP ${status}.`,
      type: 'api_error',
    },
  }),
});
