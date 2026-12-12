import { protocolError } from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import type { Err } from '@floway-dev/pipeline';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import type { OpenAIResponsesErrorBodyEx } from '@floway-dev/protocols/openai-responses';
import type {
  OperationError,
  OperationStreamError,
} from '@floway-dev/upstream';

interface OpenAIResponsesInputErrorDetails {
  readonly message: string;
  readonly param?: string | null;
  readonly code?: string | null;
  readonly errorType?: string;
}

export const openaiResponsesInputErrorBody = (
  details: OpenAIResponsesInputErrorDetails,
): OpenAIErrorBodyEx => ({
  error: {
    message: details.message,
    type: details.errorType ?? 'invalid_request_error',
    param: details.param === undefined ? 'input' : details.param,
    code: details.code === undefined ? null : details.code,
  },
});

export const openaiResponsesInputError = (
  details: OpenAIResponsesInputErrorDetails,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  protocolError(400, openaiResponsesInputErrorBody(details));

export const openaiResponsesMissingModelError = (
  modelId: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiResponsesUnsupportedModelError = (
  modelId: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(400, `Model ${modelId} does not support the /responses endpoint.`);

export const openaiResponsesRoutingUnavailableError = (
  message: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const wrapNonJsonOpenAIResponsesError = (text: string, status: number): OpenAIErrorBodyEx => {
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

export const openaiResponsesStreamErrorMessage = (error: OperationStreamError): string => {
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
