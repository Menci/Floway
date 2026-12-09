import {
  internalDebugErrorFields,
  toInternalDebugError,
  type InternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  filterResponseHeaders,
  renderUpstreamErrorResponse,
  type RenderedHttpError,
} from '../../../common/index.ts';
import { setHeader } from '@floway-dev/pipeline';
import {
  geminiGenerateContentStatusForHttpStatus,
  type GeminiGenerateContentErrorResponse,
} from '@floway-dev/protocols/gemini-generate-content';
import type { TranslateInputError } from '@floway-dev/translate';
import {
  jsonUpstreamError,
  type UpstreamError,
} from '@floway-dev/upstream';

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

export const googleRpcHttpStatusCode = (status: number): number =>
  Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;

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

const gatewayRpcStatus = (status: number): number =>
  gatewayErrorStatus(status) === 'INTERNAL' ? 500 : status;

export const geminiGenerateContentRpcErrorPayload = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): GeminiGenerateContentErrorResponse => {
  const code = googleRpcHttpStatusCode(status);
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

// ProtoJSON Any encodes the well-known Struct's arbitrary JSON under value.
// https://protobuf.dev/programming-guides/json/#any
// https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/rpc/error_details.proto#L97-L104
export const geminiGenerateContentInternalErrorPayload = (
  status: number,
  error: InternalDebugError,
): GeminiGenerateContentErrorResponse => {
  const code = googleRpcHttpStatusCode(status);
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

export const geminiGenerateContentPanicResponse = (error: unknown): Response => {
  const payload = geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error));
  return Response.json(payload, { status: payload.error.code });
};

export const geminiGenerateContentGatewayError = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): UpstreamError => jsonUpstreamError(
  'rejected',
  googleRpcHttpStatusCode(status),
  geminiGenerateContentRpcErrorPayload(status, message, extension),
);

export const geminiGenerateContentInputError = (error: TranslateInputError): UpstreamError => {
  const fields = {
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
  return geminiGenerateContentGatewayError(
    400,
    error.message,
    Object.keys(fields).length > 0 ? fields : undefined,
  );
};

export const geminiGenerateContentMissingModelError = (modelId: string): UpstreamError =>
  geminiGenerateContentGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const geminiGenerateContentUnsupportedModelError = (
  endpoint: 'generate' | 'countTokens',
) => (modelId: string): UpstreamError =>
  geminiGenerateContentGatewayError(
    400,
    `Model ${modelId} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
  );

export const geminiGenerateContentRoutingUnavailableError = (message: string): UpstreamError =>
  geminiGenerateContentGatewayError(400, message);

export const isGeminiGenerateContentErrorResponse = (
  value: unknown,
): value is GeminiGenerateContentErrorResponse => {
  if (!value || typeof value !== 'object' || !('error' in value)) return false;
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return false;
  const payload = error as Partial<GeminiGenerateContentErrorResponse['error']>;
  return typeof payload.code === 'number'
    && typeof payload.message === 'string'
    && typeof payload.status === 'string';
};

const decodeErrorBytes = (bytes: Uint8Array): string => {
  if (bytes.byteLength === 0) return '';
  try {
    return fatalUtf8Decoder.decode(bytes);
  } catch {
    return forgivingUtf8Decoder.decode(bytes);
  }
};

export const renderGeminiGenerateContentError = (error: UpstreamError): RenderedHttpError => {
  if (error.kind === 'transport') {
    throw error.error;
  }

  if (error.kind === 'rejected') {
    return renderUpstreamErrorResponse(error, {
      wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
        gatewayRpcStatus(status),
        text.trim() || 'Gemini generateContent request failed.',
      ),
    });
  }

  const filteredHeaders = filterResponseHeaders(error.head.headers);
  const text = decodeErrorBytes(error.body).trim();
  if (text.length > 0) {
    try {
      // `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
      // https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
      const parsed: unknown = JSON.parse(text);
      const unwrapped = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
      if (isGeminiGenerateContentErrorResponse(unwrapped)) {
        return {
          head: {
            status: googleRpcHttpStatusCode(unwrapped.error.code),
            headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
          },
          body: { kind: 'bytes', bytes: error.body },
        };
      }
    } catch {
      // Non-JSON payload falls through to Google RPC wrapping.
    }
  }

  const status = gatewayRpcStatus(error.head.status);
  return {
    head: {
      status,
      headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
    },
    body: {
      kind: 'json',
      value: geminiGenerateContentRpcErrorPayload(status, text || 'Upstream Gemini generateContent request failed.'),
    },
  };
};
