import {
  internalDebugErrorFields,
  toInternalDebugError,
  type InternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  bufferedBodyText,
  jsonErrorHttpResponse,
  panicHttpStatus,
  protocolError,
  renderOperationErrorResponse,
  type HostErrorRenderer,
  type HttpOperationError,
} from '../../../common/index.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import type { Err } from '@floway-dev/pipeline';
import {
  generateAnthropicId,
  type AnthropicErrorBodyEx,
  type AnthropicMessagesErrorEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { TranslateInputError } from '@floway-dev/translate';
import type { OperationError } from '@floway-dev/upstream';

// Anthropic documents each Messages API error type with its HTTP status, and
// `@anthropic-ai/sdk` maps those statuses to typed error subclasses.
// https://platform.claude.com/docs/en/api/errors#http-errors
// https://github.com/anthropics/anthropic-sdk-typescript/blob/e63850c48d2718df49897f5767f754b91d3d45c2/src/core/error.ts#L344-L362
const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['authentication_error', 401],
  ['billing_error', 402],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['request_too_large', 413],
  ['rate_limit_error', 429],
  ['api_error', 500],
  ['timeout_error', 504],
  ['overloaded_error', 529],
]);

export const anthropicMessagesErrorHttpStatus = (event: AnthropicMessagesErrorEventEx): number =>
  ERROR_HTTP_STATUS.get(event.error.type) ?? 502;

export const anthropicMessagesErrorBody = (
  type: string,
  message: string,
  extension?: Record<string, unknown>,
): AnthropicErrorBodyEx => ({
  type: 'error',
  error: {
    type,
    message,
    ...(extension === undefined ? {} : { provider_specific_fields: extension }),
  },
  request_id: generateAnthropicId('req'),
});

export const anthropicMessagesGatewayError = (
  status: number,
  type: string,
  message: string,
  extension?: Record<string, unknown>,
): Err<OperationError<AnthropicErrorBodyEx>> =>
  protocolError(status, anthropicMessagesErrorBody(type, message, extension));

export const anthropicMessagesInputError = (
  error: TranslateInputError,
): Err<OperationError<AnthropicErrorBodyEx>> => {
  const fields = {
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
  return anthropicMessagesGatewayError(
    400,
    'invalid_request_error',
    error.message,
    Object.keys(fields).length > 0 ? fields : undefined,
  );
};

export const anthropicMessagesMissingModelError = (
  modelId: string,
): Err<OperationError<AnthropicErrorBodyEx>> =>
  anthropicMessagesGatewayError(
    404,
    'not_found_error',
    `Model ${modelId} is not available on any configured upstream.`,
  );

export const anthropicMessagesUnsupportedModelError = (
  endpointPath: '/messages' | '/messages/count_tokens',
) => (modelId: string): Err<OperationError<AnthropicErrorBodyEx>> =>
  anthropicMessagesGatewayError(
    400,
    'invalid_request_error',
    `Model ${modelId} does not support the ${endpointPath} endpoint.`,
  );

export const anthropicMessagesRoutingUnavailableError = (
  message: string,
): Err<OperationError<AnthropicErrorBodyEx>> =>
  anthropicMessagesGatewayError(400, 'invalid_request_error', message);

export const internalAnthropicMessagesErrorPayload = (error: InternalDebugError): AnthropicErrorBodyEx => ({
  type: 'error',
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

export const renderAnthropicMessagesHostError: HostErrorRenderer = error => {
  switch (error.kind) {
  case 'panic':
    return jsonErrorHttpResponse(
      panicHttpStatus(error.error),
      internalAnthropicMessagesErrorPayload(toInternalDebugError(error.error)),
    );
  case 'authorization_failed':
    return jsonErrorHttpResponse(
      error.failure.status,
      anthropicMessagesErrorBody('authentication_error', error.failure.message),
    );
  case 'gateway_error':
    return jsonErrorHttpResponse(
      error.status,
      wrapNonJsonAnthropicMessagesError(error.message, error.status),
      error.headers,
    );
  }
};

export const wrapNonJsonAnthropicMessagesError = (
  text: string,
  status: number,
): AnthropicErrorBodyEx => anthropicMessagesErrorBody(
  'api_error',
  text.trim() || `Upstream returned HTTP ${status}.`,
);

export const operationErrorToAnthropicMessagesErrorEvent = (
  error: HttpOperationError,
): AnthropicMessagesErrorEventEx => {
  const rendered = renderOperationErrorResponse(error, { wrapNonJson: wrapNonJsonAnthropicMessagesError });
  const parsed = rendered.body.kind === 'json' ? rendered.body.value : null;
  if (isJsonObject(parsed) && parsed.type === 'error' && isJsonObject(parsed.error)) {
    return parsed as unknown as AnthropicMessagesErrorEventEx;
  }
  const message = isJsonObject(parsed) && isJsonObject(parsed.error) && typeof parsed.error.message === 'string'
    ? parsed.error.message
    : bufferedBodyText(rendered.body);
  return wrapNonJsonAnthropicMessagesError(message, rendered.head.status);
};
