import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import { openaiInternalErrorPayload, renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import { chatOperationFacts, type OpenAIResponsesHttpDelivery } from '../../common/facts.ts';
import { collectOpenAIResponsesEventStream } from '../lib/compact-shim.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
  openAIResponsesErrorHttpStatus,
} from '../lib/response-resource.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  sseCommentFrame,
  sseFrame,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  openaiResponsesProtocolFrameToSSEFrame,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  internalDebugErrorFields,
  toInternalDebugError,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

const withReasoningIncludedHeader = (headers: HttpHeaders): HttpHeaders => {
  const filtered = headers.filter(([name]) => name.toLowerCase() !== OPENAI_RESPONSES_REASONING_INCLUDED_HEADER);
  return [...filtered, [OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]];
};

const errorPayloadFromNotification = (notification: JsonObject): OpenAIResponsesErrorEx => {
  const source = isJsonObject(notification.error) ? notification.error : notification;
  return {
    ...source,
    code: typeof source.code === 'string' ? source.code : 'server_error',
    message: typeof source.message === 'string' ? source.message : 'Upstream OpenAI Responses SSE error',
  };
};

export interface CreateEncodeOpenAIResponsesHttpStageOptions {
  readonly keepAliveIntervalMs?: number;
  readonly maxCollectBytes?: number;
}

export const createEncodeOpenAIResponsesHttpStage = (
  options?: CreateEncodeOpenAIResponsesHttpStageOptions,
) => chatOperationFacts<'openaiResponses', OpenAIResponsesHttpDelivery>().defineStage({
  name: 'openai-responses:encode-http',
  through: {
    request: {
      needs: {
        delivery: required<OpenAIResponsesHttpDelivery>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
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
      scope.services.dump?.error(
        outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
        outcome.error.source === 'upstream' ? back.selectedCandidate?.upstream.id : undefined,
      );
      const rendered = renderProtocolError(outcome.error, back.http, 'openai');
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
      if (
        outcome.value.status === 'failed'
        || (outcome.value.status === 'incomplete' && outcome.value.error != null)
      ) {
        scope.services.dump?.failed(
          outcome.value.error?.message ?? `OpenAI Responses response reported status=${outcome.value.status}`,
        );
      }
      const headers = withReasoningIncludedHeader(
        mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
      );
      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers,
          body: encodeUtf8(JSON.stringify(outcome.value)),
          startedAt,
        },
      };
    }

    if (facts.delivery.stream) {
      const doneWire = serializeSseFrame(sseFrame('[DONE]'));
      const byteStream = scope.wrapStream<
        OpenAIResponsesStreamEventEx,
        ProtocolStreamError<HttpStreamError>,
        Uint8Array,
        HttpStreamError
      >(outcome.stream, async function* (inner, producer) {
        const cursor = producer.read(inner);
        let announced: OpenAIResponsesResultEx | undefined;
        let nextSequence = 0;
        const completedItems = new Map<number, OpenAIResponsesOutputItemEx>();

        const emitEvent = (event: OpenAIResponsesStreamEventEx): string => {
          const frame = eventFrame(event);
          producer.services.dump?.clientFrame(frame);
          return serializeSseFrame(openaiResponsesProtocolFrameToSSEFrame(frame));
        };

        const emitRawObject = (raw: JsonObject): string => {
          const seq = typeof raw.sequence_number === 'number' ? raw.sequence_number : nextSequence;
          nextSequence = Math.max(nextSequence, seq + 1);
          const stamped = { ...raw, sequence_number: seq } as unknown as OpenAIResponsesStreamEventEx;
          return emitEvent(stamped);
        };

        const failedTrailer = (failure: OpenAIResponsesErrorEx): readonly string[] => {
          if (announced === undefined) return [doneWire];
          const output = [...completedItems]
            .sort(([left], [right]) => left - right)
            .map(([, item]) => item);
          const failedEvent: OpenAIResponsesStreamEventEx = {
            type: 'response.failed',
            sequence_number: nextSequence++,
            response: {
              ...announced,
              status: 'failed',
              output,
              incomplete_details: null,
              error: failure,
            },
          };
          return [emitEvent(failedEvent), doneWire];
        };

        const renderDebugErrorFrames = (cause: unknown): readonly string[] => {
          const debug = toInternalDebugError(cause);
          const failure: OpenAIResponsesErrorEx = {
            code: debug.type,
            message: debug.message,
            provider_specific_fields: internalDebugErrorFields(debug),
          };
          const errorEvent: OpenAIResponsesStreamEventEx = {
            type: 'error',
            sequence_number: nextSequence++,
            code: failure.code,
            message: failure.message,
            param: null,
            error: failure,
          };
          return [emitEvent(errorEvent), ...failedTrailer(failure)];
        };

        try {
          yield* encodeSseByteStream(cursor, producer, {
            keepAlive: sseCommentFrame('keepalive'),
            ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
            encode: event => {
              const seq = event.sequence_number ?? nextSequence;
              const stamped: OpenAIResponsesStreamEventEx = { ...event, sequence_number: seq };
              nextSequence = Math.max(nextSequence, seq + 1);
              if ('response' in stamped) announced = stamped.response;
              if (stamped.type === 'response.output_item.done') {
                completedItems.set(stamped.output_index, stamped.item);
              }
              if (stamped.type === 'response.incomplete' && stamped.response.error != null) {
                producer.services.dump?.failed(
                  stamped.response.error.message ?? 'OpenAI Responses stream reported an incomplete response with error.',
                );
              }
              const wire = emitEvent(stamped);
              return isOpenAIResponsesTerminalEvent(stamped)
                ? { frames: [wire], done: true }
                : [wire];
            },
            trailer: () => [doneWire],
            onError: error => {
              const message = error.kind === 'transport'
                ? error.message
                : error.cause instanceof Error ? error.cause.message : String(error.cause);
              if (!producer.signal.aborted) {
                producer.services.dump?.failed(message);
              }

              if (error.kind === 'protocol' && error.event !== undefined) {
                const rawNotification = error.event.notification;
                const notification = isJsonObject(rawNotification) && rawNotification.type === 'error'
                  ? rawNotification
                  : undefined;
                const rawFailed = error.event.failed;
                const failed = isJsonObject(rawFailed)
                  && rawFailed.type === 'response.failed'
                  && isJsonObject(rawFailed.response)
                  ? rawFailed
                  : undefined;
                const frames: string[] = [];
                if (notification !== undefined) {
                  frames.push(emitRawObject(notification));
                }
                if (failed !== undefined) {
                  frames.push(emitRawObject(failed));
                  frames.push(doneWire);
                  return frames;
                }
                if (notification !== undefined) {
                  frames.push(...failedTrailer(errorPayloadFromNotification(notification)));
                  return frames;
                }
              }

              return renderDebugErrorFrames(
                error.kind === 'transport' ? new Error(error.message, { cause: error.cause }) : error.cause,
              );
            },
            onPanic: panic => renderDebugErrorFrames(panic),
          });
        } finally {
          cursor.discard();
        }
      });

      const headers = withReasoningIncludedHeader(
        mergeForwardedHttpHeaders(
          [
            ['content-type', 'text/event-stream'],
            ['cache-control', 'no-cache'],
          ],
          back.http?.headers,
        ),
      );
      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers,
          body: byteStream,
          startedAt,
        },
      };
    }

    // Non-streaming JSON response: collect event stream with cheap byte bound.
    const collected = await collectOpenAIResponsesEventStream(
      scope.read(outcome.stream),
      options?.maxCollectBytes,
    );
    if (collected.ok) {
      if (
        collected.response.status === 'failed'
        || (collected.response.status === 'incomplete' && collected.response.error != null)
      ) {
        scope.services.dump?.failed(
          collected.response.error?.message ?? `OpenAI Responses response reported status=${collected.response.status}`,
        );
      }
      const headers = withReasoningIncludedHeader(
        mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
      );
      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers,
          body: encodeUtf8(JSON.stringify(collected.response)),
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

    const err = collected.error;
    const message = err.kind === 'transport'
      ? err.message
      : err.cause instanceof Error ? err.cause.message : String(err.cause);
    scope.services.dump?.failed(message);

    if (err.kind === 'protocol' && err.event !== undefined) {
      const rawNotification = err.event.notification;
      const notification = isJsonObject(rawNotification) && rawNotification.type === 'error'
        ? rawNotification
        : undefined;
      const rawFailed = err.event.failed;
      const failed = isJsonObject(rawFailed)
        && rawFailed.type === 'response.failed'
        && isJsonObject(rawFailed.response)
        ? rawFailed
        : undefined;
      if (notification !== undefined) {
        const { sequence_number: _seq, ...body } = notification;
        return {
          ...rest,
          http: {
            status: openAIResponsesErrorHttpStatus(notification),
            headers: [['content-type', 'application/json']],
            body: encodeUtf8(JSON.stringify(body)),
            startedAt,
          },
        };
      }
      if (failed !== undefined && isJsonObject(failed.response)) {
        const headers = withReasoningIncludedHeader(
          mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
        );
        return {
          ...rest,
          http: {
            status: back.http?.status ?? 200,
            headers,
            body: encodeUtf8(JSON.stringify(failed.response)),
            startedAt,
          },
        };
      }
    }

    const debug = toInternalDebugError(err.kind === 'transport' ? new Error(err.message, { cause: err.cause }) : err.cause);
    return {
      ...rest,
      http: {
        status: 502,
        headers: [['content-type', 'application/json']],
        body: encodeUtf8(JSON.stringify(openaiInternalErrorPayload(debug))),
        startedAt,
      },
    };
  },
});

export const encodeOpenAIResponsesHttpStage = createEncodeOpenAIResponsesHttpStage();
