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
  openaiCompletionsHttpFacts,
  type OpenAICompletionsDelivery,
} from '../../common/facts.ts';
import { DEFAULT_MAX_COLLECTED_RESPONSE_BYTES } from '../../common/lib/json-bytes.ts';
import {
  collectOpenAICompletionsStream,
  isOpenAIErrorPayload,
} from '../lib/collect.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseCommentFrame,
  sseFrame,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type { OpenAICompletionsStreamEvent } from '@floway-dev/protocols/openai-completions';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export interface OpenAICompletionsEncodeStageOptions {
  readonly maxCollectionBytes?: number;
  readonly keepAliveIntervalMs?: number;
}

const errorCauseFromStreamError = (err: ProtocolStreamError<HttpStreamError>): unknown =>
  err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message));

export const createOpenAICompletionsEncodeStage = (
  options?: OpenAICompletionsEncodeStageOptions,
) => openaiCompletionsHttpFacts.defineStage({
  name: 'encode:openai-completions',
  through: {
    request: {
      needs: {
        delivery: required<OpenAICompletionsDelivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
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
      const collected = await collectOpenAICompletionsStream(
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
        const message = `Upstream OpenAI Completions response exceeded ${collected.maxBytes} bytes.`;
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
      OpenAICompletionsStreamEvent,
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
          // Record the upstream frame before stripping an unrequested usage chunk.
          producer.services.dump?.clientFrame(eventFrame(event));
          if (isOpenAIErrorPayload(event)) {
            sawError = true;
            const errorMessage = ((event as unknown as { error: { message: string } }).error).message;
            producer.services.dump?.failed(errorMessage);
            return { frames: [serializeSseFrame(sseFrame(JSON.stringify(event)))], done: true };
          }
          if (!delivery.includeUsageChunk && isOpenAIUsageOnlyEventShape(event)) {
            return [];
          }
          return [serializeSseFrame(sseFrame(JSON.stringify(event)))];
        },
        trailer: () => {
          if (sawError) return [];
          producer.services.dump?.clientFrame(doneFrame());
          return [serializeSseFrame(sseFrame('[DONE]'))];
        },
        onError: err => {
          sawError = true;
          const cause = errorCauseFromStreamError(err);
          const payload = err.kind === 'protocol' && err.event !== undefined && isOpenAIErrorPayload(err.event)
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
