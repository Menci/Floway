import {
  errorHttpResponse,
  inputErrorFields,
  jsonHttpResponse,
  localHttpHead,
  type ChatServeFailure,
  type InputErrorDetails,
} from '../../../common/lib/errors.ts';
import { localChatAnswer, type LocalChatAnswer } from '../../common/lib/local-answer.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  geminiGenerateContentStatusForHttpStatus,
  type GeminiGenerateContentErrorResponse,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  internalDebugErrorFields,
  toInternalDebugError,
  type InternalDebugError,
  type ProtocolError,
} from '@floway-dev/upstream';

export const gatewayErrorStatus = (status: number): string => {
  switch (status) {
  case 400:
  case 401:
  case 403:
  case 404:
  case 429:
  case 500:
  case 502:
  case 503:
    return geminiGenerateContentStatusForHttpStatus(status)!;
  default:
    return 'INTERNAL';
  }
};

export const gatewayRpcStatus = (status: number): number =>
  gatewayErrorStatus(status) === 'INTERNAL' ? 500 : status;

export const googleRpcHttpStatusCode = (status: number): number =>
  Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;

// ProtoJSON Any encodes the well-known Struct's arbitrary JSON under value.
// https://protobuf.dev/programming-guides/json/#any
// https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/rpc/error_details.proto#L97-L104
export const geminiGenerateContentInternalErrorPayload = (
  status: number,
  error: InternalDebugError,
): GeminiGenerateContentErrorResponse => {
  const code = gatewayRpcStatus(status);
  const { stack, ...fields } = internalDebugErrorFields(error);
  return {
    error: {
      code,
      message: error.message,
      status: gatewayErrorStatus(code),
      details: [
        ...(stack === undefined
          ? []
          : [{ '@type': 'type.googleapis.com/google.rpc.DebugInfo', stackEntries: stack.split('\n') }]),
        { '@type': 'type.googleapis.com/google.protobuf.Struct', value: { type: error.type, ...fields } },
      ],
    },
  };
};

export const geminiGenerateContentRpcErrorPayload = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): GeminiGenerateContentErrorResponse => {
  const code = gatewayRpcStatus(googleRpcHttpStatusCode(status));
  return {
    error: {
      code,
      message,
      status: gatewayErrorStatus(code),
      ...(extension === undefined
        ? {}
        : { details: [{ '@type': 'type.googleapis.com/google.protobuf.Struct', value: extension }] }),
    },
  };
};

export const isGeminiGenerateContentErrorResponse = (
  value: unknown,
): value is GeminiGenerateContentErrorResponse => {
  if (!isJsonObject(value) || !isJsonObject(value.error)) return false;
  return typeof value.error.code === 'number'
    && typeof value.error.message === 'string'
    && typeof value.error.status === 'string';
};

const extractErrorMessage = (error: unknown): string => {
  if (typeof error === 'string') return error.trim();
  if (isJsonObject(error)) {
    if (typeof error.message === 'string' && error.message.trim().length > 0) return error.message.trim();
    if (isJsonObject(error.error) && typeof error.error.message === 'string' && error.error.message.trim().length > 0) {
      return error.error.message.trim();
    }
    const serialized = JSON.stringify(error);
    return serialized === '{}' ? '' : serialized;
  }
  return '';
};

export const normalizeGeminiGenerateContentError = (
  http: HttpResponseFact | null,
  outcome: ProtocolError,
  aborted: boolean,
): HttpResponseFact => {
  if (aborted) {
    return errorHttpResponse(http, outcome, true);
  }

  if (outcome.source === 'local') {
    if (isGeminiGenerateContentErrorResponse(outcome.error)) {
      const baseHead = http ?? localHttpHead(googleRpcHttpStatusCode(outcome.error.error.code));
      if (outcome.error.error.status === 'INTERNAL') {
        const head = baseHead.status === 500 ? baseHead : { ...baseHead, status: 500, statusText: '' };
        const body: GeminiGenerateContentErrorResponse = {
          ...outcome.error,
          error: { ...outcome.error.error, code: 500 },
        };
        return jsonHttpResponse(head, body);
      }
      return jsonHttpResponse(baseHead, outcome.error);
    }
    const status = gatewayRpcStatus(http?.status ?? 500);
    const head = http === null ? localHttpHead(status) : { ...http, status, statusText: '' };
    return jsonHttpResponse(
      head,
      geminiGenerateContentRpcErrorPayload(status, extractErrorMessage(outcome.error) || 'Gemini generateContent request failed.'),
    );
  }

  // `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
  // https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
  const unwrapped = Array.isArray(outcome.error) && outcome.error.length === 1
    ? outcome.error[0]
    : outcome.error;
  if (isGeminiGenerateContentErrorResponse(unwrapped)) {
    const status = googleRpcHttpStatusCode(unwrapped.error.code);
    const head = http === null
      ? localHttpHead(status)
      : http.status === status
        ? http
        : { ...http, status, statusText: '' };
    return jsonHttpResponse(head, outcome.error);
  }

  const rawStatus = http === null || (http.status >= 200 && http.status < 300) ? 502 : http.status;
  const status = gatewayRpcStatus(rawStatus);
  const head = http === null ? localHttpHead(status) : { ...http, status, statusText: '' };
  return jsonHttpResponse(
    head,
    geminiGenerateContentRpcErrorPayload(
      status,
      extractErrorMessage(outcome.error) || 'Upstream Gemini generateContent request failed.',
    ),
  );
};

export const geminiGenerateContentInputError = (error: InputErrorDetails): LocalChatAnswer =>
  localChatAnswer(400, geminiGenerateContentRpcErrorPayload(400, error.message, inputErrorFields(error)));

export const geminiGenerateContentRoutingError = (
  failure: ChatServeFailure,
  endpoint: 'generate' | 'countTokens' = 'generate',
): LocalChatAnswer => {
  switch (failure.kind) {
  case 'routing-unavailable':
    return localChatAnswer(400, geminiGenerateContentRpcErrorPayload(400, failure.message));
  case 'model-missing':
    return localChatAnswer(
      404,
      geminiGenerateContentRpcErrorPayload(404, `Model ${failure.model} is not available on any configured upstream.`),
    );
  case 'model-unsupported':
    return localChatAnswer(
      400,
      geminiGenerateContentRpcErrorPayload(
        400,
        `Model ${failure.model} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
      ),
    );
  }
};

export const geminiGenerateContentPanicResponse = (error: unknown): Response =>
  Response.json(geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error)), { status: 500 });
