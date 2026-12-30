import {
  bufferedBodyText,
  jsonErrorHttpResponse,
  protocolError,
  renderOperationErrorResponse,
  type HostErrorRenderer,
  type HttpOperationError,
} from '../../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
} from '../../../common/lib/openai-errors.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import type { Err } from '@floway-dev/pipeline';
import { type OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import type {
  OpenAIResponsesErrorBodyEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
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
  endpointPath: '/responses' | '/responses/input_tokens',
): ((modelId: string) => Err<OperationError<OpenAIResponsesErrorBodyEx>>) =>
  modelId => localApiError(400, `Model ${modelId} does not support the ${endpointPath} endpoint.`);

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

export const renderOpenAIResponsesHostError: HostErrorRenderer = error => {
  if (error.kind === 'gateway_error') {
    return jsonErrorHttpResponse(
      error.status,
      wrapNonJsonOpenAIResponsesError(error.message, error.status),
      error.headers,
    );
  }
  return renderOpenAIHostError(error);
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

export const operationErrorToOpenAIResponsesErrorEvent = (
  error: HttpOperationError,
): OpenAIResponsesStreamEventEx => {
  const rendered = renderOperationErrorResponse(error, { wrapNonJson: wrapNonJsonOpenAIResponsesError });
  const parsed = rendered.body.kind === 'json' ? rendered.body.value : null;
  let code = `http_${rendered.head.status}`;
  let message = '';
  let nestedError: (Record<string, unknown> & { code: string }) | null = null;

  if (isJsonObject(parsed)) {
    if (isJsonObject(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.code === 'string') code = errObj.code;
      else if (typeof errObj.type === 'string') code = errObj.type;
      if (typeof errObj.message === 'string') message = errObj.message;
      nestedError = { ...errObj, code };
    } else if (typeof parsed.message === 'string') {
      if (typeof parsed.code === 'string') code = parsed.code;
      message = parsed.message;
    }
  }

  if (message.length === 0) {
    message = bufferedBodyText(rendered.body) || `HTTP ${rendered.head.status}`;
  }
  const failure = nestedError !== null ? { ...nestedError, message } : { code, message };
  return {
    type: 'error',
    sequence_number: 0,
    code: failure.code,
    message: failure.message,
    param: null,
    error: failure,
  };
};
