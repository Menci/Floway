import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import { renderUpstreamErrorResponse } from '../../../common/index.ts';
import type { TranslateInputError } from '@floway-dev/translate';
import {
  jsonProtocolError,
  type HttpResponseHead,
  type ProtocolError,
} from '@floway-dev/upstream';

export const openaiChatCompletionsGatewayError = (
  status: number,
  message: string,
  extra?: { readonly param: string; readonly code: string | null },
): ProtocolError => jsonProtocolError(
  status,
  {
    error: {
      message,
      type: 'invalid_request_error',
      ...extra,
    },
  },
  'local',
);

export const openaiChatCompletionsInputError = (error: TranslateInputError): ProtocolError =>
  openaiChatCompletionsGatewayError(400, error.message, {
    param: error.param ?? 'messages',
    code: null,
  });

export const openaiChatCompletionsMissingModelError = (modelId: string): ProtocolError =>
  openaiChatCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiChatCompletionsUnsupportedModelError = (modelId: string): ProtocolError =>
  openaiChatCompletionsGatewayError(400, `Model ${modelId} does not support the /chat/completions endpoint.`);

export const openaiChatCompletionsRoutingUnavailableError = (message: string): ProtocolError =>
  openaiChatCompletionsGatewayError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const openaiChatCompletionsPanicResponse = (error: unknown): Response =>
  Response.json(openaiInternalErrorPayload(toInternalDebugError(error)), { status: 502 });

export const renderOpenAIChatCompletionsError = (
  error: ProtocolError,
  head: HttpResponseHead | null,
) => renderUpstreamErrorResponse(error, {
  head,
  wrapNonJson: (text, status) => ({
    error: {
      message: text.trim() || `Upstream returned HTTP ${status}.`,
      type: 'api_error',
    },
  }),
});
