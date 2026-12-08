import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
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
  doneFrame,
  eventFrame,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  isOpenAIChatCompletionsErrorEvent,
  openaiChatCompletionsErrorPayloadMessage,
  openaiChatCompletionsProtocolFrameToSSEFrame,
  type OpenAIChatCompletionsResultEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { TranslateInputError } from '@floway-dev/translate';
import {
  jsonProtocolError,
  sseHttpBody,
  toInternalDebugError,
  type HttpResponseHead,
  type ProtocolError,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');
const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

export const openaiChatCompletionsGatewayError = (
  status: number,
  message: string,
  extra?: { readonly param: string; readonly code: string | null },
): ProtocolError => jsonProtocolError(
  status,
  {
    error: {
      message,
      type: 'invalid_request_error',
      ...extra,
    },
  },
  'local',
);

export const openaiChatCompletionsInputError = (error: TranslateInputError): ProtocolError =>
  openaiChatCompletionsGatewayError(400, error.message, {
    param: error.param ?? 'messages',
    code: null,
  });

export const openaiChatCompletionsMissingModelError = (modelId: string): ProtocolError =>
  openaiChatCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiChatCompletionsUnsupportedModelError = (modelId: string): ProtocolError =>
  openaiChatCompletionsGatewayError(400, `Model ${modelId} does not support the /chat/completions endpoint.`);

export const openaiChatCompletionsRoutingUnavailableError = (message: string): ProtocolError =>
  openaiChatCompletionsGatewayError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const openaiChatCompletionsPanicResponse = (error: unknown): Response =>
  Response.json(openaiInternalErrorPayload(toInternalDebugError(error)), { status: 502 });

export const renderOpenAIChatCompletionsError = (
  error: ProtocolError,
  head: HttpResponseHead | null,
) => renderUpstreamErrorResponse(error, {
  head,
  wrapNonJson: (text, status) => ({
    error: {
      message: text.trim() || `Upstream returned HTTP ${status}.`,
      type: 'api_error',
    },
  }),
});

// The SDK throws on a top-level error object, including in unnamed SSE data.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L56-L73
const encodeOpenAISseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return sseFrame(JSON.stringify(payload));
};

const createOpenAIChatCompletionsCollector = (
  dump: GatewayServices['dump'],
): StreamCollector<OpenAIChatCompletionsStreamEventEx, OpenAIChatCompletionsResultEx> => {
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  let errorMessage: string | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorMessage !== null) return { kind: 'continue' };
      const msg = openaiChatCompletionsErrorPayloadMessage(event);
      if (msg !== null) {
        errorMessage = msg;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorMessage !== null) {
        const cause = new Error(`Upstream OpenAI Chat Completions SSE error: ${errorMessage}`);
        dump?.failed(cause);
        return {
          kind: 'error',
          error: jsonProtocolError(
            502,
            openaiInternalErrorPayload(toInternalDebugError(cause)),
            'upstream',
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export interface EncodeOpenAIChatCompletionsHttpOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAIChatCompletionsHttpStage = (
  options: EncodeOpenAIChatCompletionsHttpOptions = {},
) => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return gatewayHttpSpaces.openaiChatCompletions.stage.step({
    name: 'openai-chat-completions:encode-http',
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
        const rendered = renderOpenAIChatCompletionsError(response.error, upstreamHead);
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
          createOpenAIChatCompletionsCollector(scope.services.dump),
          streamError => {
            const cause = upstreamStreamErrorToError(streamError);
            scope.services.dump?.failed(cause);
            return jsonProtocolError(
              502,
              openaiInternalErrorPayload(toInternalDebugError(cause)),
              'upstream',
            );
          },
        );
        if (!collected.ok) {
          const rendered = renderOpenAIChatCompletionsError(collected.error, upstreamHead);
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

      const sseStream = wrapSseStream(scope, response.value, () => {
        let sawErrorEvent = false;
        return {
          keepAliveFrame: KEEP_ALIVE_FRAME,
          keepAliveIntervalMs,
          panicLogMessage: 'Mid-stream panic while encoding OpenAI Chat Completions SSE response',
          onEvent: (event, producer) => {
            const frame = eventFrame(event);
            producer.services.dump?.frame(frame);
            if (isOpenAIChatCompletionsErrorEvent(event)) {
              sawErrorEvent = true;
              producer.services.dump?.failed('Upstream SSE reported an error');
            }
            const sse = openaiChatCompletionsProtocolFrameToSSEFrame(frame, {
              includeUsageChunk: delivery.includeUsageChunk,
            });
            return sse === null ? [] : [sse];
          },
          onEof: producer => {
            if (sawErrorEvent) return [];
            producer.services.dump?.frame(doneFrame());
            return [DONE_FRAME];
          },
          onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
          onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
        };
      });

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
