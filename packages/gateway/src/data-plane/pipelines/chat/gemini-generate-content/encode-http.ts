import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
import {
  filterResponseHeaders,
  protocolErrorHeaders,
  protocolErrorStatus,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseByteStream,
  type GatewayOpFactSpace,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
} from '../../common/index.ts';
import {
  collectManagedStream,
  defineChatOpFacts,
  type StreamCollector,
} from '../common/index.ts';
import {
  required,
  setHeader,
  type HttpHeaders,
  type Stage,
} from '@floway-dev/pipeline';
import { eventFrame, sseRawFrame } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentProtocolFrameToSSEFrame,
  geminiGenerateContentStatusForHttpStatus,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { TranslateInputError } from '@floway-dev/translate';
import {
  encodeJsonBody,
  internalDebugErrorFields,
  jsonProtocolError,
  toInternalDebugError,
  type HttpResponseFact,
  type InternalDebugError,
  type ProtocolError,
} from '@floway-dev/upstream';

export interface GeminiGenerateContentDelivery {
  readonly stream: boolean;
}

export const geminiGenerateContentFacts = defineChatOpFacts<
  'geminiGenerateContent',
  GeminiGenerateContentDelivery
>();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// GenerateContent defines no keep-alive event, and Google's Go SDK rejects
// SSE comments: every `\n\n`-delimited block must start with `data:`, except
// an empty one, which it skips.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
const KEEP_ALIVE_BYTES = textEncoder.encode(serializeSseFrame(sseRawFrame('\n\n')));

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
): ProtocolError => jsonProtocolError(
  googleRpcHttpStatusCode(status),
  geminiGenerateContentRpcErrorPayload(status, message, extension),
  'local',
);

export const geminiGenerateContentInputError = (error: TranslateInputError): ProtocolError => {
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

export const geminiGenerateContentMissingModelError = (modelId: string): ProtocolError =>
  geminiGenerateContentGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const geminiGenerateContentUnsupportedModelError = (
  endpoint: 'generate' | 'countTokens',
) => (modelId: string): ProtocolError =>
  geminiGenerateContentGatewayError(
    400,
    `Model ${modelId} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
  );

export const geminiGenerateContentRoutingUnavailableError = (message: string): ProtocolError =>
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

const parseJsonSilent = (value: string): unknown => {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
};

export const renderGeminiGenerateContentError = (
  error: ProtocolError,
  http: HttpResponseFact | null,
): { readonly status: number; readonly headers: HttpHeaders; readonly body: Uint8Array } => {
  if (error.source === 'local') {
    return renderUpstreamErrorResponse(error, {
      http,
      wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
        gatewayRpcStatus(status),
        text.trim() || 'Gemini generateContent request failed.',
      ),
    });
  }

  const rawStatus = protocolErrorStatus(error, http);
  const rawHeaders = protocolErrorHeaders(error, http);
  const filteredHeaders = filterResponseHeaders(rawHeaders);
  const message = error.body === null ? '' : textDecoder.decode(error.body).trim();
  const parsed = message.length > 0 ? parseJsonSilent(message) : undefined;
  // `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
  // https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
  const unwrapped = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  if (isGeminiGenerateContentErrorResponse(unwrapped)) {
    return {
      status: googleRpcHttpStatusCode(unwrapped.error.code),
      headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
      body: error.body!,
    };
  }

  const status = gatewayRpcStatus(rawStatus);
  return {
    status,
    headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
    body: encodeJsonBody(
      geminiGenerateContentRpcErrorPayload(status, message || 'Upstream Gemini generateContent request failed.'),
    ),
  };
};

const encodeGeminiSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): Uint8Array => {
  const payload = geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return textEncoder.encode(serializeSseFrame(geminiGenerateContentProtocolFrameToSSEFrame(frame)!));
};

const jsonHeadersFromUpstream = (http: HttpResponseFact | null): HttpHeaders => {
  const filtered = http === null ? [] : filterResponseHeaders(http.headers, { stripContentType: true });
  return setHeader(filtered, 'content-type', 'application/json');
};

const createGeminiCollector = (
  http: HttpResponseFact | null,
  dump: GatewayServices['dump'],
): StreamCollector<GeminiGenerateContentStreamEvent, GeminiGenerateContentResult> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let errorEvent: GeminiGenerateContentErrorResponse | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorEvent !== null) return { kind: 'continue' };
      if (isGeminiGenerateContentErrorEvent(event)) {
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.status}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: jsonProtocolError(
            googleRpcHttpStatusCode(errorEvent.error.code),
            errorEvent,
            'upstream',
            http?.headers,
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export interface EncodeGeminiGenerateContentHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeGeminiGenerateContentHttpStage = (
  options: EncodeGeminiGenerateContentHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return geminiGenerateContentFacts.defineStage({
    name: 'gemini-generate-content:encode-http',
    through: {
      request: {
        needs: { delivery: required },
        consumes: ['delivery'],
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        consumes: ['http', 'outcome'],
        provides: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
      },
    },
    execute: async (facts, scope) => {
      const { delivery, ...nextFacts } = facts;
      const answer = await scope.next(nextFacts);
      const { http, outcome, ...restAnswer } = answer;

      if (outcome.kind === 'error') {
        const rendered = renderGeminiGenerateContentError(outcome.error, http);
        return {
          ...restAnswer,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind === 'result') {
        return {
          ...restAnswer,
          'http.status': http?.status ?? 200,
          'http.headers': jsonHeadersFromUpstream(http),
          'http.body': encodeJsonBody(outcome.value),
        };
      }

      if (!delivery.stream) {
        const collected = await collectManagedStream(
          scope,
          outcome.stream,
          createGeminiCollector(http, scope.services.dump),
          streamError => {
            const cause = upstreamStreamErrorToError(streamError);
            scope.services.dump?.failed(cause);
            return jsonProtocolError(
              502,
              geminiGenerateContentInternalErrorPayload(502, toInternalDebugError(cause)),
              'local',
            );
          },
        );
        if (collected.kind === 'error') {
          const rendered = renderGeminiGenerateContentError(collected.error, http);
          return {
            ...restAnswer,
            'http.status': rendered.status,
            'http.headers': rendered.headers,
            'http.body': rendered.body,
          };
        }
        return {
          ...restAnswer,
          'http.status': http?.status ?? 200,
          'http.headers': jsonHeadersFromUpstream(http),
          'http.body': encodeJsonBody(collected.value),
        };
      }

      const byteStream = wrapSseByteStream(scope, outcome.stream, () => ({
        keepAliveBytes: KEEP_ALIVE_BYTES,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
        onEvent: (event, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (isGeminiGenerateContentErrorEvent(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
          return sse === null ? [] : [textEncoder.encode(serializeSseFrame(sse))];
        },
        onStreamError: (streamError, producer) => [encodeGeminiSseFailure(streamError, producer.services.dump)],
        onPanic: (panic, producer) => [encodeGeminiSseFailure(panic, producer.services.dump)],
      }));

      return {
        ...restAnswer,
        'http.status': http?.status ?? 200,
        'http.headers': sseResponseHeaders(http),
        'http.body': byteStream,
      };
    },
  });
};

export const createEncodeGeminiCountTokensHttpStage = (
  space: GatewayOpFactSpace<'geminiGenerateContentCountTokens'>,
): Stage<
  GatewayOpRequestFacts<'geminiGenerateContentCountTokens'>,
  GatewayOpResponseFacts<'geminiGenerateContentCountTokens'>,
  GatewayServices,
  'through'
> =>
  space.defineStage({
    name: 'gemini-generate-content:count-tokens:encode-http',
    through: {
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        consumes: ['http', 'outcome'],
        provides: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      const { http, outcome, ...restAnswer } = answer;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
            status,
            text.trim() || 'Upstream token counting request failed.',
          ),
        });
        return {
          ...restAnswer,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      return {
        ...restAnswer,
        'http.status': http?.status ?? 200,
        'http.headers': jsonHeadersFromUpstream(http),
        'http.body': encodeJsonBody(outcome.value),
      };
    },
  });
