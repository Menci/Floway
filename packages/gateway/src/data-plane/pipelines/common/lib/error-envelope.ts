import { encodeUtf8 } from './body-reader.ts';
import { mergeForwardedHttpHeaders } from './headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { generateAnthropicId } from '@floway-dev/protocols/anthropic-messages';
import { finiteJsonNumberValue, isJsonObject } from '@floway-dev/protocols/common';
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

export type ClientErrorProtocol = 'openai' | 'anthropic' | 'gemini';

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

export const geminiGatewayHttpStatus = (status: number): number =>
  gatewayErrorStatus(status) === 'INTERNAL' ? 500 : status;

export const googleRpcHttpStatusCode = (status: number): number =>
  Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;

export const isGeminiGenerateContentErrorResponse = (
  value: unknown,
): value is GeminiGenerateContentErrorResponse => {
  if (!isJsonObject(value) || !isJsonObject(value.error)) return false;
  const payload = value.error;
  return finiteJsonNumberValue(payload.code) !== undefined
    && typeof payload.message === 'string'
    && typeof payload.status === 'string';
};

export const openaiInternalErrorPayload = (error: InternalDebugError) => ({
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

export const anthropicInternalErrorPayload = (error: InternalDebugError) => ({
  type: 'error',
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

// ProtoJSON Any encodes the well-known Struct's arbitrary JSON under `value`.
// https://protobuf.dev/programming-guides/json/#any
// https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/rpc/error_details.proto#L97-L104
export const geminiInternalErrorPayload = (
  status: number,
  error: InternalDebugError,
): GeminiGenerateContentErrorResponse => {
  const normalizedStatus = geminiGatewayHttpStatus(googleRpcHttpStatusCode(status));
  const { stack, ...fields } = internalDebugErrorFields(error);
  return {
    error: {
      code: normalizedStatus,
      message: error.message,
      status: gatewayErrorStatus(normalizedStatus),
      details: [
        ...(stack === undefined
          ? []
          : [{ '@type': 'type.googleapis.com/google.rpc.DebugInfo', stackEntries: stack.split('\n') }]),
        { '@type': 'type.googleapis.com/google.protobuf.Struct', value: { type: error.type, ...fields } },
      ],
    },
  };
};

// Uniform pre-header panic envelope renderer across data-plane HTTP routes,
// always using HTTP 500 by default (and aligning Gemini `INTERNAL` with 500).
export const panicResponse = (
  error: unknown,
  protocol: ClientErrorProtocol,
  status = 500,
): Response => {
  const debug = toInternalDebugError(error);
  switch (protocol) {
  case 'openai':
    return Response.json(openaiInternalErrorPayload(debug), { status });
  case 'anthropic':
    return Response.json(anthropicInternalErrorPayload(debug), { status });
  case 'gemini': {
    const payload = geminiInternalErrorPayload(status, debug);
    return Response.json(payload, { status: payload.error.code });
  }
  }
};

const anthropicErrorTypeForStatus = (status: number): string => {
  switch (status) {
  case 400: return 'invalid_request_error';
  case 401: return 'authentication_error';
  case 403: return 'permission_error';
  case 404: return 'not_found_error';
  case 413: return 'request_too_large';
  case 429: return 'rate_limit_error';
  case 529: return 'overloaded_error';
  default: return 'api_error';
  }
};

export interface RenderedProtocolError {
  readonly status: number;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
}

export const renderProtocolError = (
  error: ProtocolError,
  http: HttpResponseFact | null,
  protocol: ClientErrorProtocol,
): RenderedProtocolError => {
  const rawStatus = error.status ?? http?.status ?? 502;
  const upstreamHeaders = error.headers ?? http?.headers;

  if (typeof error.body !== 'string') {
    const status = protocol === 'gemini' && error.source === 'upstream'
      ? Array.isArray(error.body)
        ? error.body.length === 1 && isGeminiGenerateContentErrorResponse(error.body[0])
          ? googleRpcHttpStatusCode(finiteJsonNumberValue(error.body[0].error.code) ?? rawStatus)
          : rawStatus
        : isJsonObject(error.body) && isGeminiGenerateContentErrorResponse(error.body)
          ? googleRpcHttpStatusCode(finiteJsonNumberValue(error.body.error.code) ?? rawStatus)
          : rawStatus
      : rawStatus;
    return {
      status,
      headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHeaders),
      body: encodeUtf8(JSON.stringify(error.body)),
    };
  }

  const trimmed = error.body.trim();
  if (protocol === 'gemini' && error.source === 'upstream') {
    // `:streamGenerateContent` wraps non-2xx RPC errors in a single-element JSON array.
    // https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.length === 1 && isGeminiGenerateContentErrorResponse(parsed[0])) {
      return {
        status: googleRpcHttpStatusCode(finiteJsonNumberValue(parsed[0].error.code) ?? rawStatus),
        headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHeaders),
        body: encodeUtf8(trimmed),
      };
    }
  }

  const status = protocol === 'gemini' ? geminiGatewayHttpStatus(googleRpcHttpStatusCode(rawStatus)) : rawStatus;
  const headers = mergeForwardedHttpHeaders([['content-type', 'application/json']], upstreamHeaders);

  switch (protocol) {
  case 'openai': {
    const message = trimmed || `Upstream request failed with status ${status}.`;
    return {
      status,
      headers,
      body: encodeUtf8(JSON.stringify({
        error: {
          type: status >= 500 ? 'server_error' : 'invalid_request_error',
          message,
        },
      })),
    };
  }
  case 'anthropic': {
    const message = trimmed || `Upstream request failed with status ${status}.`;
    return {
      status,
      headers,
      body: encodeUtf8(JSON.stringify({
        type: 'error',
        error: {
          type: anthropicErrorTypeForStatus(status),
          message,
        },
        request_id: generateAnthropicId('req'),
      })),
    };
  }
  case 'gemini': {
    const message = trimmed || 'Upstream Gemini generateContent request failed.';
    return {
      status,
      headers,
      body: encodeUtf8(JSON.stringify({
        error: {
          code: status,
          message,
          status: gatewayErrorStatus(status),
        },
      })),
    };
  }
  }
};

export const invalidRequestResponse = (
  message: string,
  type: 'api_error' | 'invalid_request_error' = 'api_error',
): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({ error: { message, type } })),
  startedAt: performance.now(),
});

export const badRequestResponse = (
  message: string,
  extra?: { readonly param?: string; readonly code?: string | null },
): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({
    error: {
      type: 'invalid_request_error',
      message,
      ...(extra?.param !== undefined ? { param: extra.param } : {}),
      ...(extra?.code !== undefined ? { code: extra.code } : {}),
    },
  })),
  startedAt: performance.now(),
});

export const localErrorResponse = (
  error: ProtocolError,
  protocol: ClientErrorProtocol,
): { readonly http: HttpResponseFact } => {
  const rendered = renderProtocolError(error, null, protocol);
  return {
    http: {
      status: rendered.status,
      headers: rendered.headers,
      body: rendered.body,
      startedAt: performance.now(),
    },
  };
};
