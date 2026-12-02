import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import {
  anthropicInternalErrorPayload,
  renderProtocolError,
} from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  chatOperationFacts,
  type AnthropicMessagesDelivery,
} from '../../common/facts.ts';
import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import { createAnthropicMessagesCompletenessValidator } from '../../common/lib/stream-completeness.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  eventFrame,
  isJsonObject,
  sseFrame,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export interface CreateEncodeAnthropicMessagesHttpStageOptions {
  readonly keepAliveIntervalMs?: number;
  readonly maxCollectBytes?: number;
}

export const createEncodeAnthropicMessagesHttpStage = (
  options?: CreateEncodeAnthropicMessagesHttpStageOptions,
) => chatOperationFacts<'anthropicMessages', AnthropicMessagesDelivery>().defineStage({
  name: 'anthropic-messages:encode-http',
  through: {
    request: {
      needs: {
        delivery: required<AnthropicMessagesDelivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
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

    const abortedResponse = () => ({
      ...rest,
      http: {
        status: 499,
        headers: [] as const,
        body: new Uint8Array(0),
        startedAt,
      },
    });

    const badGatewayResponse = (cause: unknown) => ({
      ...rest,
      http: {
        status: 502,
        headers: [['content-type', 'application/json']] as const,
        body: encodeUtf8(JSON.stringify(anthropicInternalErrorPayload(toInternalDebugError(cause)))),
        startedAt,
      },
    });

    if (outcome.kind === 'error') {
      if (scope.signal.aborted) {
        return abortedResponse();
      }
      scope.services.dump?.error(
        outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
        outcome.error.source === 'upstream' ? back.selectedCandidate?.upstream.id : undefined,
      );
      const rendered = renderProtocolError(outcome.error, back.http, 'anthropic');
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

    if (delivery.stream) {
      const byteStream = scope.wrapStream<
        AnthropicMessagesStreamEventEx,
        ProtocolStreamError<HttpStreamError>,
        Uint8Array,
        HttpStreamError
      >(outcome.stream, async function* (inner, producer) {
        const cursor = producer.read(inner);
        const completeness = createAnthropicMessagesCompletenessValidator();
        let sawError = false;
        const renderApiErrorEvent = (cause: unknown): readonly string[] => {
          // Anthropic's SSE error body uses Messages API error types.
          // https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
          const payload = anthropicInternalErrorPayload(toInternalDebugError(cause));
          const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
          producer.services.dump?.clientFrame(eventFrame(event));
          return [serializeSseFrame(sseFrame(JSON.stringify(event), 'error'))];
        };

        yield* encodeSseByteStream(cursor, producer, {
          keepAlive: sseFrame(JSON.stringify({ type: 'ping' }), 'ping'),
          ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
          encode: event => {
            const frame = eventFrame(event);
            producer.services.dump?.clientFrame(frame);
            const sse = anthropicMessagesProtocolFrameToSSEFrame(frame);
            const wire = sse === null ? '' : serializeSseFrame(sse);
            const frames = wire.length > 0 ? [wire] : [];
            if (event.type === 'error') {
              sawError = true;
              if (!producer.signal.aborted) {
                producer.services.dump?.failed(event.error.message);
              }
              return { frames, done: true };
            }
            completeness.observe(event);
            if (event.type === 'message_stop') return { frames, done: true };
            return frames;
          },
          trailer: () => {
            if (sawError || completeness.isComplete()) return [];
            const missing = new Error(completeness.incompleteMessage);
            if (!producer.signal.aborted) {
              producer.services.dump?.failed(missing);
            }
            return renderApiErrorEvent(missing);
          },
          onError: error => {
            sawError = true;
            const message = error.kind === 'transport'
              ? error.message
              : error.cause instanceof Error ? error.cause.message : String(error.cause);
            if (!producer.signal.aborted) {
              producer.services.dump?.failed(message);
            }

            if (
              error.kind === 'protocol'
              && isJsonObject(error.event)
              && error.event.type === 'error'
              && isJsonObject(error.event.error)
            ) {
              producer.services.dump?.clientFrame(eventFrame(error.event));
              return [serializeSseFrame(sseFrame(JSON.stringify(error.event), 'error'))];
            }

            const cause = error.kind === 'transport'
              ? new Error(error.message, { cause: error.cause })
              : error.cause;
            return renderApiErrorEvent(cause);
          },
          onPanic: panic => renderApiErrorEvent(panic),
        });
      });

      const headers = mergeForwardedHttpHeaders(
        [
          ['content-type', 'text/event-stream'],
          ['cache-control', 'no-cache'],
        ],
        back.http?.headers,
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

    // Non-streaming JSON response: accumulate incrementally with a cheap byte bound.
    const maxCollectBytes = options?.maxCollectBytes ?? DEFAULT_MAX_COLLECTED_RESPONSE_BYTES;
    const cursor = scope.read(outcome.stream);
    const accumulator = createAnthropicMessagesEventAccumulator();
    const completeness = createAnthropicMessagesCompletenessValidator();
    let collectedBytes = 0;

    try {
      for await (const item of cursor) {
        if (!item.ok) {
          if (scope.signal.aborted) {
            return abortedResponse();
          }
          const err = item.error;
          const cause = err.kind === 'transport'
            ? new Error(err.message, { cause: err.cause })
            : err.cause;
          scope.services.dump?.failed(cause);
          return badGatewayResponse(cause);
        }

        collectedBytes += estimateJsonValueBytes(item.value, maxCollectBytes - collectedBytes + 1);
        if (collectedBytes > maxCollectBytes) {
          if (scope.signal.aborted) {
            return abortedResponse();
          }
          const overflow = new Error('Anthropic Messages response accumulation exceeded maximum buffer size.');
          scope.services.dump?.failed(overflow);
          return badGatewayResponse(overflow);
        }

        if (item.value.type === 'error') {
          if (scope.signal.aborted) {
            return abortedResponse();
          }
          const error = new Error(item.value.error.message);
          scope.services.dump?.failed(error);
          return badGatewayResponse(error);
        }

        try {
          accumulator.accept(item.value);
        } catch (error) {
          if (scope.signal.aborted) {
            return abortedResponse();
          }
          scope.services.dump?.failed(error);
          return badGatewayResponse(error);
        }

        completeness.observe(item.value);
        if (item.value.type === 'message_stop') break;
      }
    } finally {
      cursor.discard();
    }

    if (!completeness.isComplete()) {
      if (scope.signal.aborted) {
        return abortedResponse();
      }
      const missing = new Error(completeness.incompleteMessage);
      scope.services.dump?.failed(missing);
      return badGatewayResponse(missing);
    }

    try {
      const assembled = accumulator.result();
      return {
        ...rest,
        http: {
          status: back.http?.status ?? 200,
          headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
          body: encodeUtf8(JSON.stringify(assembled)),
          startedAt,
        },
      };
    } catch (error) {
      if (scope.signal.aborted) {
        return abortedResponse();
      }
      scope.services.dump?.failed(error);
      return badGatewayResponse(error);
    }
  },
});
