import {
  panicHttpStatus,
  protocolError,
  renderedErrorText,
  type HostErrorRenderer,
  type RenderedHttpError,
} from './errors.ts';
import { jsonErrorHttpResponse } from './http-response.ts';
import { internalDebugErrorFields, toInternalDebugError } from '../../../shared/internal-error.ts';
import type { GatewayServices } from '../space.ts';
import type { EarlyStreamFailure } from '../stages/early-stream.ts';
import type { Err } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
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

const formatOpenAIJsonDataEarlyError = (
  response: RenderedHttpError,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => {
  const parsed = response.body.kind === 'json' ? response.body.value : null;
  const payload = isJsonObject(parsed) && isJsonObject(parsed.error)
    ? parsed
    : { error: { message: renderedErrorText(response) || `HTTP ${response.head.status}`, type: 'api_error' } };
  dump?.frame(eventFrame(payload));
  return [sseFrame(JSON.stringify(payload))];
};

export const formatOpenAIEarlyFailure = (
  failure: EarlyStreamFailure,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] =>
  failure.kind === 'panic'
    ? [encodeOpenAISseFailure(failure.error, dump)]
    : formatOpenAIJsonDataEarlyError(failure.response, dump);
