import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import { openaiInternalErrorPayload, renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  chatOperationFacts,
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
) => chatOperationFacts<'openaiCompletions', OpenAICompletionsDelivery>().defineStage({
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
      if (scope.signal.aborted) {
        return {
          ...rest,
          http: {
            status: 499,
            headers: [],
            body: new Uint8Array(0),
            startedAt,
          },
        };
      }
      const rendered = renderProtocolError(outcome.error, back.http, 'openai');
      scope.services.dump?.error(
        outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
        outcome.error.source === 'upstream' ? back.selectedCandidate?.upstream.id : undefined,
      );
      return {
        ...rest,
        http: {
          status: rendered.status,
          headers: rendered.headers,
          body: rendered.body,
          startedAt,
        },
      };
    }

    if (outcome.kind === 'result') {
      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
          body: encodeUtf8(JSON.stringify(outcome.value)),
          startedAt,
        },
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
          http: {
            status: back.http?.status ?? 200,
            headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
            body: encodeUtf8(JSON.stringify(collected.value)),
            startedAt,
          },
        };
      }
      if (scope.signal.aborted) {
        return {
          ...rest,
          http: {
            status: 499,
            headers: [],
            body: new Uint8Array(0),
            startedAt,
          },
        };
      }
      if (collected.kind === 'wire-error') {
        scope.services.dump?.failed(collected.cause);
        const rendered = renderProtocolError({ source: 'upstream', status: 502, body: collected.body }, back.http, 'openai');
        return {
          ...rest,
          http: {
            status: rendered.status,
            headers: rendered.headers,
            body: rendered.body,
            startedAt,
          },
        };
      }
      if (collected.kind === 'overflow') {
        const message = `Upstream OpenAI Completions response exceeded ${collected.maxBytes} bytes.`;
        scope.services.dump?.failed(message);
        const rendered = renderProtocolError({ source: 'upstream', status: 502, body: message }, back.http, 'openai');
        return {
          ...rest,
          http: {
            status: rendered.status,
            headers: rendered.headers,
            body: rendered.body,
            startedAt,
          },
        };
      }
      scope.services.dump?.failed(collected.cause);
      return {
        ...rest,
        http: {
          status: 502,
          headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
          body: encodeUtf8(JSON.stringify(openaiInternalErrorPayload(toInternalDebugError(collected.cause)))),
          startedAt,
        },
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
      http: {
        status: back.http?.status ?? 200,
        headers: mergeForwardedHttpHeaders(
          [
            ['content-type', 'text/event-stream; charset=utf-8'],
            ['cache-control', 'no-cache'],
          ],
          back.http?.headers,
        ),
        body: encodedStream,
        startedAt,
      },
    };
  },
});
