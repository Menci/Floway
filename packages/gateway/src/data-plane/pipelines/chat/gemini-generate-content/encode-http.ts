import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  jsonResponseHeaders,
  protocolErrorHeaders,
  protocolErrorStatus,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
  type GatewayServices,
  type RenderedHttpError,
} from '../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../common/index.ts';
import {
  required,
  setHeader,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  sseRawFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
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
  internalDebugErrorFields,
  jsonProtocolError,
  sseHttpBody,
  toInternalDebugError,
  type HttpResponseHead,
  type InternalDebugError,
  type ProtocolError,
} from '@floway-dev/upstream';

// GenerateContent defines no keep-alive event, and Google's Go SDK rejects
// SSE comments: every `\n\n`-delimited block must start with `data:`, except
// an empty one, which it skips.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
const KEEP_ALIVE_FRAME: SseWritableFrame = sseRawFrame('\n\n');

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

export const renderGeminiGenerateContentError = (
  error: ProtocolError,
  head: HttpResponseHead | null,
): RenderedHttpError => {
  if (error.source === 'local') {
    return renderUpstreamErrorResponse(error, {
      head,
      wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
        gatewayRpcStatus(status),
        text.trim() || 'Gemini generateContent request failed.',
      ),
    });
  }

  const rawStatus = protocolErrorStatus(error, head);
  const rawHeaders = protocolErrorHeaders(error, head);
  const filteredHeaders = filterResponseHeaders(rawHeaders);

  if (error.body.kind === 'json') {
    // `:streamGenerateContent` returns non-2xx errors wrapped in a single-element JSON array.
    // https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
    const parsed = error.body.value;
    const unwrapped = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
    if (isGeminiGenerateContentErrorResponse(unwrapped)) {
      return {
        head: {
          status: googleRpcHttpStatusCode(unwrapped.error.code),
          headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
        },
        body: error.body,
      };
    }
  }

  const message = error.body.kind === 'text'
    ? error.body.text.trim()
    : error.body.kind === 'json'
      ? JSON.stringify(error.body.value)
      : '';
  const status = gatewayRpcStatus(rawStatus);
  return {
    head: {
      status,
      headers: setHeader(filteredHeaders, 'content-type', 'application/json'),
    },
    body: {
      kind: 'json',
      value: geminiGenerateContentRpcErrorPayload(status, message || 'Upstream Gemini generateContent request failed.'),
    },
  };
};

const encodeGeminiSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

const createGeminiCollector = (
  head: HttpResponseHead | null,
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
            head?.headers,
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

  return gatewayHttpSpaces.geminiGenerateContent.stage.step({
    name: 'gemini-generate-content:encode-http',
    request: {
      needs: { delivery: required },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const { delivery, ...nextReq } = req;
      const res = await scope.next(nextReq);
      const { 'upstream.head': upstreamHead, response, ...restRes } = res;

      if (!response.ok) {
        const rendered = renderGeminiGenerateContentError(response.error, upstreamHead);
        return {
          ...restRes,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!delivery.stream) {
        const collected = await collectStream(
          scope,
          response.value,
          createGeminiCollector(upstreamHead, scope.services.dump),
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
        if (!collected.ok) {
          const rendered = renderGeminiGenerateContentError(collected.error, upstreamHead);
          return {
            ...restRes,
            'http.head': rendered.head,
            'http.body': rendered.body,
          };
        }
        return {
          ...restRes,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: jsonResponseHeaders(upstreamHead),
          },
          'http.body': { kind: 'json', value: collected.value },
        };
      }

      const sseStream = wrapSseStream(scope, response.value, () => ({
        keepAliveFrame: KEEP_ALIVE_FRAME,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
        onEvent: (event, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (isGeminiGenerateContentErrorEvent(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
          return sse === null ? [] : [sse];
        },
        onStreamError: (streamError, producer) => [encodeGeminiSseFailure(streamError, producer.services.dump)],
        onPanic: (panic, producer) => [encodeGeminiSseFailure(panic, producer.services.dump)],
      }));

      return {
        ...restRes,
        'http.head': {
          status: upstreamHead?.status ?? 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'http.body': sseHttpBody(sseStream),
      };
    },
  });
};

export const encodeGeminiCountTokensHttpStage = gatewayHttpSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gemini-generate-content:count-tokens:encode-http',
  response: {
    needs: {
      'upstream.head': required,
      response: required,
    },
    consumes: ['upstream.head', 'response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'upstream.head': upstreamHead, response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        head: upstreamHead,
        wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
          status,
          text.trim() || 'Upstream token counting request failed.',
        ),
      });
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    return {
      ...restRes,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value: response.value },
    };
  },
});
