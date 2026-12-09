import { protocolErrorResponse } from '../../common/lib/errors.ts';
import {
  isAbortedUpstreamStreamError,
  upstreamStreamErrorToError,
} from '../../common/lib/http-encode.ts';
import { chatTargetPicker } from '../common/lib/target-picker.ts';
import { openaiErrorBody, type OpenAIErrorBody } from '@floway-dev/protocols/common';
import type {
  OperationErrorResponse,
  UpstreamStreamError,
} from '@floway-dev/upstream';

export { isAbortedUpstreamStreamError, upstreamStreamErrorToError };

// Covers both generate and compact: every non-Responses target is reachable
// via the compact shim, which pivots compact to generate dispatch.
export const openaiResponsesTarget = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export interface OpenAIResponsesInputErrorDetails {
  readonly message: string;
  readonly param?: string | null;
  readonly code?: string | null;
  readonly errorType?: string;
}

export const openaiResponsesInputErrorBody = (
  details: OpenAIResponsesInputErrorDetails,
): OpenAIErrorBody => ({
  error: {
    message: details.message,
    type: details.errorType ?? 'invalid_request_error',
    param: details.param === undefined ? 'input' : details.param,
    code: details.code === undefined ? null : details.code,
  },
});

export const openaiResponsesInputError = (
  details: OpenAIResponsesInputErrorDetails,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(400, openaiResponsesInputErrorBody(details));

export const openaiResponsesMissingModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    404,
    openaiErrorBody(`Model ${modelId} is not available on any configured upstream.`),
  );

export const openaiResponsesUnsupportedModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    400,
    openaiErrorBody(`Model ${modelId} does not support the /responses endpoint.`),
  );

export const openaiResponsesRoutingUnavailableError = (message: string): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(
    400,
    openaiErrorBody(message, 'invalid_request_error', {
      param: 'input',
      code: 'responses_item_routing_unavailable',
    }),
  );

export const wrapNonJsonOpenAIResponsesError = (text: string, status: number): OpenAIErrorBody => {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return {
    error: {
      type,
      code: type,
      message: text.length > 0 ? text : `OpenAI Responses request failed with status ${status}.`,
      param: null,
    },
  };
};

export const upstreamStreamErrorMessage = (error: UpstreamStreamError): string => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error ? error.reason.message : 'OpenAI Responses stream aborted';
  case 'transport':
    return error.error.kind === 'aborted'
      ? (error.error.reason instanceof Error ? error.error.reason.message : 'OpenAI Responses stream aborted')
      : error.error.error.message;
  case 'parse':
  case 'incomplete':
    return error.message;
  }
};
