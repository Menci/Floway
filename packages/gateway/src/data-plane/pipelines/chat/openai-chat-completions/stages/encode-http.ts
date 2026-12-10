import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonHttpBody,
  jsonResponseHeaders,
  sseHttpBody,
  sseResponseHeaders,
  upstreamStreamErrorToError,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../../common/index.ts';
import { renderOpenAIChatCompletionsError } from '../lib/encode-http.ts';
import {
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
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
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsResultEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');
const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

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
          error: renderOpenAIChatCompletionsError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: openaiInternalErrorPayload(toInternalDebugError(cause)) },
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeOpenAIChatCompletionsHttpStage = defineStep({
  name: 'gateway:openai-chat-completions:encode-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      stream: required<boolean>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    consumes: ['stream'],
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
    },
  },
  execute: async (req, scope) => {
    const includeUsageChunk = req.payload.stream_options?.include_usage === true;
    const { stream: wantsStream, ...nextReq } = req;
    const res = await scope.next(nextReq);
    const { response, 'outbound.http.head': headResult, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderOpenAIChatCompletionsError(headResult, response.error);
      return {
        ...restRes,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:openai-chat-completions:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const stream = response.value;

    if (!wantsStream) {
      const collected = await collectStream(
        scope,
        stream,
        createOpenAIChatCompletionsCollector(scope.services.dump),
        streamError => {
          const cause = upstreamStreamErrorToError(streamError);
          scope.services.dump?.failed(cause);
          return renderOpenAIChatCompletionsError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: openaiInternalErrorPayload(toInternalDebugError(cause)) },
          );
        },
      );
      if (!collected.ok) {
        return {
          ...restRes,
          'inbound.http.head': collected.error.head,
          'inbound.http.body': collected.error.body,
        };
      }
      return {
        ...restRes,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(collected.value),
      };
    }

    const sseStream = wrapSseStream(scope, stream, () => {
      let sawErrorEvent = false;
      return {
        keepAliveFrame: KEEP_ALIVE_FRAME,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Chat Completions SSE response',
        onEvent: (event, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (isOpenAIChatCompletionsErrorEvent(event)) {
            sawErrorEvent = true;
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = openaiChatCompletionsProtocolFrameToSSEFrame(frame, {
            includeUsageChunk,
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
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: sseResponseHeaders(upstreamHead),
      },
      'inbound.http.body': sseHttpBody(sseStream),
    };
  },
});
