import { internalDebugErrorFields, toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  jsonErrorHttpResponse,
  protocolErrorResponse,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import {
  isJsonObject,
  openaiErrorBody,
  type OpenAIErrorBody,
} from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type {
  OperationErrorResponse,
  OperationStreamError,
} from '@floway-dev/upstream';

const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['authentication_error', 401],
  ['invalid_api_key', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['unprocessable_entity_error', 422],
  ['rate_limit_error', 429],
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['internal_error', 500],
  ['api_error', 500],
  ['overloaded_error', 503],
]);

// OpenAI SDKs classify API failures by these HTTP categories.
// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
export const openaiResponsesErrorHttpStatus = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): number => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  const payload = ('error' in fields && isJsonObject(fields.error)
    ? fields.error
    : fields) as Readonly<Record<string, unknown>>;
  const details = isJsonObject(payload.provider_specific_fields)
    ? payload.provider_specific_fields
    : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

export const internalOpenAIResponsesErrorPayload = (error: unknown): OpenAIErrorBody => {
  const debug = toInternalDebugError(error);
  return {
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  };
};

export const openaiResponsesPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, internalOpenAIResponsesErrorPayload(error));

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
