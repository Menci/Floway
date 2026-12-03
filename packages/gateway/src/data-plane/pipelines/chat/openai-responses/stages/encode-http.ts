import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import {
  abortedHttpResponse,
  badGatewayHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
  sseHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  openaiResponsesHttpFacts,
  type OpenAIResponsesHttpDelivery,
} from '../../common/facts.ts';
import {
  collectOpenAIResponsesEventStream,
  openAIResponsesErrorHttpStatus,
} from '../../common/lib/compact.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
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
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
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

const REASONING_INCLUDED_HEADERS: HttpHeaders = [
  [OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE],
];

const isPolicyRefusalCode = (code: unknown): boolean =>
  code === 'bio_policy' || code === 'cyber_policy';

const errorPayloadFromNotification = (notification: JsonObject): OpenAIResponsesErrorEx => {
  const { type: _type, sequence_number: _sequence, ...fields } = notification;
  const source = isJsonObject(fields.error) ? fields.error : fields;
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
) => openaiResponsesHttpFacts.defineStage({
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
      if (
        outcome.value.status === 'failed'
        || (outcome.value.status === 'incomplete' && outcome.value.error != null)
      ) {
        scope.services.dump?.failed(
          outcome.value.error?.message ?? `OpenAI Responses response reported status=${outcome.value.status}`,
        );
      }
      return {
        ...rest,
        http: jsonHttpResponse(outcome.value, back.http, {
          extraHeaders: REASONING_INCLUDED_HEADERS,
          startedAt,
        }),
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
        let upstreamFailure: OpenAIResponsesErrorEx | undefined;
        let sawTerminal = false;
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
              if (stamped.type === 'error') {
                upstreamFailure = errorPayloadFromNotification(stamped as unknown as JsonObject);
                producer.services.dump?.failed(
                  upstreamFailure.message || 'Upstream OpenAI Responses SSE error',
                );
              }
              if (
                stamped.type === 'response.failed'
                && !isPolicyRefusalCode(stamped.response.error?.code)
              ) {
                producer.services.dump?.failed(
                  stamped.response.error?.message ?? 'OpenAI Responses stream reported a failed response.',
                );
              }
              if (stamped.type === 'response.incomplete' && stamped.response.error != null) {
                producer.services.dump?.failed(
                  stamped.response.error.message ?? 'OpenAI Responses stream reported an incomplete response with error.',
                );
              }
              const wire = emitEvent(stamped);
              if (isOpenAIResponsesTerminalEvent(stamped)) {
                sawTerminal = true;
                return { frames: [wire], done: true };
              }
              return [wire];
            },
            trailer: () => {
              if (sawTerminal) return [doneWire];
              if (upstreamFailure !== undefined) return failedTrailer(upstreamFailure);
              const missingTerminal = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
              producer.services.dump?.failed(missingTerminal);
              return renderDebugErrorFrames(missingTerminal);
            },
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

              if (upstreamFailure !== undefined) {
                return failedTrailer(upstreamFailure);
              }

              return renderDebugErrorFrames(
                error.kind === 'transport' ? new Error(error.message, { cause: error.cause }) : error.cause,
              );
            },
            onPanic: panic => (
              upstreamFailure !== undefined
                ? failedTrailer(upstreamFailure)
                : renderDebugErrorFrames(panic)
            ),
          });
        } finally {
          cursor.discard();
        }
      });

      return {
        ...rest,
        http: sseHttpResponse(byteStream, back.http, {
          extraHeaders: REASONING_INCLUDED_HEADERS,
          startedAt,
        }),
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
      return {
        ...rest,
        http: jsonHttpResponse(collected.response, back.http, {
          extraHeaders: REASONING_INCLUDED_HEADERS,
          startedAt,
        }),
      };
    }

    if (scope.signal.aborted) {
      return {
        ...rest,
        http: abortedHttpResponse(startedAt),
      };
    }

    const err = collected.error;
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
        const message = err.cause instanceof Error ? err.cause.message : String(err.cause);
        scope.services.dump?.failed(message);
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
        const message = err.cause instanceof Error ? err.cause.message : String(err.cause);
        scope.services.dump?.failed(message);
        return {
          ...rest,
          http: jsonHttpResponse(failed.response, back.http, {
            extraHeaders: REASONING_INCLUDED_HEADERS,
            startedAt,
          }),
        };
      }
    }

    const cause = err.kind === 'transport' ? new Error(err.message, { cause: err.cause }) : err.cause;
    return {
      ...rest,
      http: badGatewayHttpResponse(cause, null, 'openai', {
        signal: scope.signal,
        ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
        startedAt,
      }),
    };
  },
});
