import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
  type GatewayServices,
} from '../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../common/index.ts';
import { required } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
  generateAnthropicId,
  type AnthropicMessagesErrorEventEx,
  type AnthropicMessagesResult,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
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

const KEEP_ALIVE_FRAME: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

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
) => ({
  type: 'error' as const,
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
): ProtocolError => jsonProtocolError(status, anthropicMessagesErrorBody(type, message, extension), 'local');

export const anthropicMessagesInputError = (error: TranslateInputError): ProtocolError => {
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

export const anthropicMessagesMissingModelError = (modelId: string): ProtocolError =>
  anthropicMessagesGatewayError(
    404,
    'not_found_error',
    `Model ${modelId} is not available on any configured upstream.`,
  );

export const anthropicMessagesUnsupportedModelError = (
  endpointPath: '/messages' | '/messages/count_tokens',
) => (modelId: string): ProtocolError =>
  anthropicMessagesGatewayError(
    400,
    'invalid_request_error',
    `Model ${modelId} does not support the ${endpointPath} endpoint.`,
  );

export const anthropicMessagesRoutingUnavailableError = (message: string): ProtocolError =>
  anthropicMessagesGatewayError(400, 'invalid_request_error', message);

export const internalAnthropicMessagesErrorPayload = (error: InternalDebugError) => ({
  type: 'error' as const,
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

export const anthropicMessagesPanicResponse = (error: unknown): Response =>
  Response.json(internalAnthropicMessagesErrorPayload(toInternalDebugError(error)), { status: 502 });

// Anthropic's SSE error body uses its Messages API error types.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
const encodeAnthropicSseFailure = (
  error: unknown,
  recordFrame?: (frame: ReturnType<typeof eventFrame>) => void,
): SseWritableFrame => {
  const payload = internalAnthropicMessagesErrorPayload(toInternalDebugError(error));
  const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
  recordFrame?.(eventFrame(event));
  return sseFrame(JSON.stringify(event), 'error');
};

export const renderAnthropicMessagesError = (
  error: ProtocolError,
  head: HttpResponseHead | null,
) => renderUpstreamErrorResponse(error, {
  head,
  wrapNonJson: (text, status) => anthropicMessagesErrorBody(
    'api_error',
    text.trim() || `Upstream returned HTTP ${status}.`,
  ),
});

const createAnthropicCollector = (
  head: HttpResponseHead | null,
  dump: GatewayServices['dump'],
): StreamCollector<AnthropicMessagesStreamEventEx, AnthropicMessagesResult> => {
  const accumulator = createAnthropicMessagesEventAccumulator();
  let sawTerminal = false;
  let errorEvent: AnthropicMessagesErrorEventEx | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (sawTerminal) return { kind: 'continue' };
      if (event.type === 'error') {
        sawTerminal = true;
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      if (event.type === 'message_stop') sawTerminal = true;
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.type}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: jsonProtocolError(
            anthropicMessagesErrorHttpStatus(errorEvent),
            errorEvent,
            'upstream',
            head?.headers,
          ),
        };
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return {
          kind: 'error',
          error: jsonProtocolError(
            502,
            internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)),
            'upstream',
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export interface EncodeAnthropicMessagesHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeAnthropicMessagesHttpStage = (
  options: EncodeAnthropicMessagesHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return gatewayHttpSpaces.anthropicMessages.stage.step({
    name: 'anthropic-messages:encode-http',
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
        const rendered = renderAnthropicMessagesError(response.error, upstreamHead);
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
          createAnthropicCollector(upstreamHead, scope.services.dump),
          streamError => {
            const cause = upstreamStreamErrorToError(streamError);
            scope.services.dump?.failed(cause);
            return jsonProtocolError(
              502,
              internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)),
              'upstream',
            );
          },
        );
        if (!collected.ok) {
          const rendered = renderAnthropicMessagesError(collected.error, upstreamHead);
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
        panicLogMessage: 'Mid-stream panic while encoding Anthropic Messages SSE response',
        onEvent: (event, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (event.type === 'error') {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = anthropicMessagesProtocolFrameToSSEFrame(frame);
          return sse === null ? [] : [sse];
        },
        onStreamError: (streamError, producer) => [
          encodeAnthropicSseFailure(streamError, frame => producer.services.dump?.frame(frame)),
        ],
        onPanic: (panic, producer) => [
          encodeAnthropicSseFailure(panic, frame => producer.services.dump?.frame(frame)),
        ],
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

export const encodeAnthropicCountTokensHttpStage = gatewayHttpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'anthropic-messages:count-tokens:encode-http',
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
      const rendered = renderAnthropicMessagesError(response.error, upstreamHead);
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
