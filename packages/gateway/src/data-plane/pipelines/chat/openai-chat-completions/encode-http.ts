import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
import {
  filterResponseHeaders,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseByteStream,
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
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  sseCommentFrame,
  sseFrame,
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
  encodeJsonBody,
  jsonProtocolError,
  toInternalDebugError,
  type HttpResponseFact,
  type ProtocolError,
} from '@floway-dev/upstream';

export interface OpenAIChatCompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export const openaiChatCompletionsFacts = defineChatOpFacts<
  'openaiChatCompletions',
  OpenAIChatCompletionsDelivery
>();

const textEncoder = new TextEncoder();
const KEEP_ALIVE_BYTES = textEncoder.encode(serializeSseFrame(sseCommentFrame('keepalive')));
const DONE_BYTES = textEncoder.encode(serializeSseFrame(sseFrame('[DONE]')));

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
  http: HttpResponseFact | null,
) => renderUpstreamErrorResponse(error, {
  http,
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
): Uint8Array => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(payload))));
};

const jsonHeadersFromUpstream = (http: HttpResponseFact | null): HttpHeaders => {
  const filtered = http === null ? [] : filterResponseHeaders(http.headers, { stripContentType: true });
  return setHeader(filtered, 'content-type', 'application/json');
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

  return openaiChatCompletionsFacts.defineStage({
    name: 'openai-chat-completions:encode-http',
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
        const rendered = renderOpenAIChatCompletionsError(outcome.error, http);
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
        if (collected.kind === 'error') {
          const rendered = renderOpenAIChatCompletionsError(collected.error, http);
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

      const byteStream = wrapSseByteStream(scope, outcome.stream, () => {
        let sawErrorEvent = false;
        return {
          keepAliveBytes: KEEP_ALIVE_BYTES,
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
            return sse === null ? [] : [textEncoder.encode(serializeSseFrame(sse))];
          },
          onEof: producer => {
            if (sawErrorEvent) return [];
            producer.services.dump?.frame(doneFrame());
            return [DONE_BYTES];
          },
          onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
          onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
        };
      });

      return {
        ...restAnswer,
        'http.status': http?.status ?? 200,
        'http.headers': sseResponseHeaders(http),
        'http.body': byteStream,
      };
    },
  });
};
