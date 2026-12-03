import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  abortedHttpResponse,
  badGatewayHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
  sseHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/error-envelope.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  openaiChatCompletionsHttpFacts,
  type OpenAIChatCompletionsDelivery,
} from '../../common/facts.ts';
import { DEFAULT_MAX_COLLECTED_RESPONSE_BYTES } from '../../common/lib/json-bytes.ts';
import {
  collectOpenAIChatCompletionsStream,
  isOpenAIChatCompletionsErrorEvent,
} from '../lib/collect.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  sseCommentFrame,
  sseFrame,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  openaiChatCompletionsErrorPayloadMessage,
  openaiChatCompletionsProtocolFrameToSSEFrame,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export interface OpenAIChatCompletionsEncodeStageOptions {
  readonly maxCollectionBytes?: number;
  readonly keepAliveIntervalMs?: number;
}

const errorCauseFromStreamError = (err: ProtocolStreamError<HttpStreamError>): unknown =>
  err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message));

export const createOpenAIChatCompletionsEncodeStage = (
  options?: OpenAIChatCompletionsEncodeStageOptions,
) => openaiChatCompletionsHttpFacts.defineStage({
  name: 'encode:openai-chat-completions',
  through: {
    request: {
      needs: {
        delivery: required<OpenAIChatCompletionsDelivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  execute: async (facts, scope) => {
    const { delivery, ...forward } = facts;
    const back = await scope.next(forward);
    const { outcome, ...rest } = back;
    const startedAt = back.http?.startedAt ?? performance.now();

    if (outcome.kind === 'error') {
      return {
        ...rest,
        http: protocolErrorHttpResponse(outcome.error, back.http, 'openai', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          ...(back.selectedCandidate !== undefined ? { upstreamId: back.selectedCandidate.upstream.id } : {}),
          startedAt,
        }),
      };
    }

    if (outcome.kind === 'result') {
      return {
        ...rest,
        http: jsonHttpResponse(outcome.value, back.http, { startedAt }),
      };
    }

    if (!delivery.stream) {
      const cursor = scope.read(outcome.stream);
      const collected = await collectOpenAIChatCompletionsStream(
        cursor,
        options?.maxCollectionBytes ?? DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
      );
      if (collected.kind === 'ok') {
        return {
          ...rest,
          http: jsonHttpResponse(collected.value, back.http, { startedAt }),
        };
      }
      if (scope.signal.aborted) {
        return {
          ...rest,
          http: abortedHttpResponse(startedAt),
        };
      }
      if (collected.kind === 'wire-error') {
        scope.services.dump?.failed(collected.cause);
        return {
          ...rest,
          http: protocolErrorHttpResponse(
            { source: 'upstream', status: 502, body: collected.body },
            back.http,
            'openai',
            { startedAt },
          ),
        };
      }
      if (collected.kind === 'overflow') {
        const message = `Upstream OpenAI Chat Completions response exceeded ${collected.maxBytes} bytes.`;
        scope.services.dump?.failed(message);
        return {
          ...rest,
          http: protocolErrorHttpResponse(
            { source: 'upstream', status: 502, body: message },
            back.http,
            'openai',
            { startedAt },
          ),
        };
      }
      return {
        ...rest,
        http: badGatewayHttpResponse(collected.cause, back.http, 'openai', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          startedAt,
        }),
      };
    }

    const encodedStream = scope.wrapStream<
      OpenAIChatCompletionsStreamEvent,
      ProtocolStreamError<HttpStreamError>,
      Uint8Array,
      HttpStreamError
    >(outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      let sawError = false;
      yield* encodeSseByteStream(cursor, producer, {
        keepAlive: sseCommentFrame('keepalive'),
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encode: event => {
          const frame = eventFrame(event);
          producer.services.dump?.clientFrame(frame);
          const sse = openaiChatCompletionsProtocolFrameToSSEFrame(frame, {
            includeUsageChunk: delivery.includeUsageChunk,
          });
          const frames = sse === null ? [] : [serializeSseFrame(sse)];
          const errorMessage = openaiChatCompletionsErrorPayloadMessage(event);
          if (errorMessage !== null) {
            sawError = true;
            producer.services.dump?.failed(errorMessage);
            return { frames, done: true };
          }
          return frames;
        },
        trailer: () => {
          if (sawError) return [];
          producer.services.dump?.clientFrame(doneFrame());
          return [serializeSseFrame(sseFrame('[DONE]'))];
        },
        onError: err => {
          sawError = true;
          const cause = errorCauseFromStreamError(err);
          const payload = err.kind === 'protocol' && err.event !== undefined && isOpenAIChatCompletionsErrorEvent(err.event)
            ? err.event
            : openaiInternalErrorPayload(toInternalDebugError(cause));
          producer.services.dump?.failed(cause);
          producer.services.dump?.clientFrame(eventFrame(payload));
          return [serializeSseFrame(sseFrame(JSON.stringify(payload)))];
        },
        onPanic: panic => {
          const payload = openaiInternalErrorPayload(toInternalDebugError(panic));
          producer.services.dump?.clientFrame(eventFrame(payload));
          return [serializeSseFrame(sseFrame(JSON.stringify(payload)))];
        },
      });
    });

    return {
      ...rest,
      http: sseHttpResponse(encodedStream, back.http, {
        contentType: 'text/event-stream; charset=utf-8',
        startedAt,
      }),
    };
  },
});
