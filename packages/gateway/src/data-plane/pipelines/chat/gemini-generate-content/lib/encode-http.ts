import {
  internalDebugErrorFields,
  toInternalDebugError,
  type InternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  filterResponseHeaders,
  jsonErrorHttpResponse,
  protocolError,
  renderedErrorText,
  type EarlyStreamFailure,
  type GatewayServices,
  type HostErrorRenderer,
  type RenderedHttpError,
} from '../../../common/index.ts';
import { setHeader, type Err } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  sseFrame,
  sseRawFrame,
  type BufferedHttpBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentProtocolFrameToSSEFrame,
  geminiGenerateContentStatusForHttpStatus,
  googleRpcHttpStatusCode,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { TranslateInputError } from '@floway-dev/translate';
import type { OperationError } from '@floway-dev/upstream';

const gatewayErrorStatus = (status: number): string => {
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
export const internalGeminiGenerateContentErrorPayload = (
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

export const renderGeminiGenerateContentHostError: HostErrorRenderer = error => {
  switch (error.kind) {
  case 'panic': {
    const payload = internalGeminiGenerateContentErrorPayload(500, toInternalDebugError(error.error));
    return jsonErrorHttpResponse(payload.error.code, payload);
  }
  case 'authorization_failed': {
    const payload = geminiGenerateContentRpcErrorPayload(error.failure.status, error.failure.message);
    return jsonErrorHttpResponse(payload.error.code, payload);
  }
  }
};

export const geminiGenerateContentGatewayError = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): Err<OperationError<GeminiGenerateContentErrorResponse>> => protocolError(
  googleRpcHttpStatusCode(status),
  geminiGenerateContentRpcErrorPayload(status, message, extension),
);

export const geminiGenerateContentInputError = (
  error: TranslateInputError,
): Err<OperationError<GeminiGenerateContentErrorResponse>> => {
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

export const geminiGenerateContentMissingModelError = (
  modelId: string,
): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const geminiGenerateContentUnsupportedModelError = (
  endpoint: 'generate' | 'countTokens',
) => (modelId: string): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(
    400,
    `Model ${modelId} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
  );

export const geminiGenerateContentRoutingUnavailableError = (
  message: string,
): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(400, message);

const forgivingUtf8Decoder = new TextDecoder();

const rawErrorSnippet = (body: BufferedHttpBody): string => {
  switch (body.kind) {
  case 'none':
    return '';
  case 'text':
    return body.text.trim();
  case 'bytes':
    return forgivingUtf8Decoder.decode(body.bytes).trim();
  case 'json':
    return JSON.stringify(body.value);
  }
};

export const renderGeminiGenerateContentError = (
  error: OperationError<GeminiGenerateContentErrorResponse>,
): RenderedHttpError => {
  if (error.kind === 'transport') {
    throw error.error;
  }
  if (error.kind === 'aborted') {
    return {
      head: { status: 499, headers: [] },
      body: { kind: 'none' },
    };
  }

  const { head } = error;
  const headers = setHeader(
    filterResponseHeaders(head.headers, { stripContentType: true }),
    'content-type',
    'application/json',
  );

  if (error.kind === 'protocol') {
    return {
      head: { status: head.status, headers },
      body: { kind: 'json', value: error.error },
    };
  }

  const status = gatewayRpcStatus(head.status);
  const snippet = rawErrorSnippet(error.body);
  return {
    head: { status, headers },
    body: {
      kind: 'json',
      value: geminiGenerateContentRpcErrorPayload(
        status,
        snippet || 'Upstream Gemini generateContent request failed.',
      ),
    },
  };
};

// GenerateContent defines no keep-alive event, and Google's Go SDK rejects
// SSE comments: every `\n\n`-delimited block must start with `data:`, except
// an empty one, which it skips.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
export const GEMINI_SSE_KEEP_ALIVE_FRAME: SseWritableFrame = sseRawFrame('\n\n');

export const encodeGeminiSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = internalGeminiGenerateContentErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

const formatGeminiEarlyError = (
  response: RenderedHttpError,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => {
  const parsed = response.body.kind === 'json' ? response.body.value : null;
  const payload = isJsonObject(parsed) && isJsonObject(parsed.error)
    ? parsed
    : {
        error: {
          code: response.head.status,
          message: renderedErrorText(response) || `HTTP ${response.head.status}`,
          status: 'UNKNOWN',
        },
      };
  dump?.frame(eventFrame(payload));
  return [sseFrame(JSON.stringify(payload))];
};

export const formatGeminiEarlyFailure = (
  failure: EarlyStreamFailure,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] =>
  failure.kind === 'panic'
    ? [encodeGeminiSseFailure(failure.error, dump)]
    : formatGeminiEarlyError(failure.response, dump);
