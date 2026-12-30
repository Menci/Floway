import { internalDebugErrorFields, toInternalDebugError } from '../../../shared/internal-error.ts';
import type { GatewayServices } from '../space.ts';
import {
  bufferedBodyText,
  panicHttpStatus,
  protocolError,
  renderOperationErrorResponse,
  type HostErrorRenderer,
  type HttpOperationError,
} from './errors.ts';
import { jsonErrorHttpResponse } from './http-response.ts';
import { isJsonObject, readSafeJsonInteger } from '@floway-dev/json-shared';
import type { Err } from '@floway-dev/pipeline';
import {
  eventFrame,
  openaiErrorBody,
  sseFrame,
  type OpenAIErrorBodyEx,
  type OpenAIErrorExtra,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OperationError, ProtocolOp } from '@floway-dev/upstream';

export const openaiInternalErrorPayload = (error: unknown): OpenAIErrorBodyEx => {
  const debug = toInternalDebugError(error);
  return {
    error: {
      type: debug.type,
      message: debug.message,
      provider_specific_fields: internalDebugErrorFields(debug),
    },
  };
};

export const renderOpenAIHostError: HostErrorRenderer = error => {
  switch (error.kind) {
  case 'panic':
    return jsonErrorHttpResponse(panicHttpStatus(error.error), openaiInternalErrorPayload(error.error));
  case 'authorization_failed':
    return jsonErrorHttpResponse(
      error.failure.status,
      openaiErrorBody(error.failure.message, 'authentication_error', { code: error.failure.reason }),
    );
  case 'gateway_error':
    return jsonErrorHttpResponse(
      error.status,
      wrapNonJsonApiError(error.message, error.status),
      error.headers,
    );
  }
};

export const localApiError = (
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(status, openaiErrorBody(message, 'invalid_request_error', extra));

export const openaiUnsupportedUpstreamError = (
  op: ProtocolOp,
) => (upstreamKind: string): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(
    400,
    openaiErrorBody(
      `Upstream kind '${upstreamKind}' does not support operation '${op}'.`,
      'invalid_request_error',
      { code: 'model_not_supported' },
    ),
  );

export const wrapNonJsonApiError = (text: string, status: number): OpenAIErrorBodyEx => {
  const trimmed = text.trim();
  return {
    error: {
      message: trimmed.length > 0 ? trimmed : `Upstream returned HTTP ${status}`,
      type: 'api_error',
    },
  };
};

// The OpenAI SDK throws on a top-level error object, including in unnamed SSE data.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L56-L73
export const encodeOpenAISseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = openaiInternalErrorPayload(error);
  dump?.frame(eventFrame(payload));
  return sseFrame(JSON.stringify(payload));
};

export const operationErrorToOpenAIErrorEvent = (
  error: HttpOperationError,
): OpenAIErrorBodyEx => {
  const rendered = renderOperationErrorResponse(error, { wrapNonJson: wrapNonJsonApiError });
  const parsed = rendered.body.kind === 'json' ? rendered.body.value : null;
  if (isJsonObject(parsed) && isJsonObject(parsed.error)) {
    return parsed as unknown as OpenAIErrorBodyEx;
  }
  return wrapNonJsonApiError(bufferedBodyText(rendered.body), rendered.head.status);
};

// OpenAI SDKs classify API failures by these HTTP categories.
// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
const OPENAI_ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['content_policy_violation', 400],
  ['moderation_blocked', 400],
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
  ['bad_gateway', 502],
  ['overloaded_error', 503],
]);

// Derives an HTTP status for an OpenAI in-band SSE error payload when
// materializing a scalar HTTP response. Prefers numeric upstream status codes
// carried in `provider_specific_fields.code` before falling back to OpenAI's
// error `code` / `type` taxonomy.
export const openaiErrorHttpStatus = (
  payload: Readonly<Record<string, unknown>>,
): number => {
  const details = isJsonObject(payload.provider_specific_fields)
    ? payload.provider_specific_fields
    : undefined;
  const providerCode = readSafeJsonInteger(details?.code);
  if (providerCode !== undefined && providerCode >= 400 && providerCode <= 599) {
    return providerCode;
  }
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = OPENAI_ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};
