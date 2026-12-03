import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  abortedHttpResponse,
  badGatewayHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
  sseHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { anthropicInternalErrorPayload } from '../../../common/lib/error-envelope.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  anthropicMessagesHttpFacts,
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
) => anthropicMessagesHttpFacts.defineStage({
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

    const failBadGateway = (cause: unknown) => ({
      ...rest,
      http: badGatewayHttpResponse(cause, back.http, 'anthropic', {
        signal: scope.signal,
        ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
        startedAt,
      }),
    });

    if (outcome.kind === 'error') {
      return {
        ...rest,
        http: protocolErrorHttpResponse(outcome.error, back.http, 'anthropic', {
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

      return {
        ...rest,
        http: sseHttpResponse(byteStream, back.http, { startedAt }),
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
          if (scope.signal.aborted) return { ...rest, http: abortedHttpResponse(startedAt) };
          const err = item.error;
          const cause = err.kind === 'transport'
            ? new Error(err.message, { cause: err.cause })
            : err.cause;
          return failBadGateway(cause);
        }

        collectedBytes += estimateJsonValueBytes(item.value, maxCollectBytes - collectedBytes + 1);
        if (collectedBytes > maxCollectBytes) {
          return failBadGateway(new Error('Anthropic Messages response accumulation exceeded maximum buffer size.'));
        }

        if (item.value.type === 'error') {
          return failBadGateway(new Error(item.value.error.message));
        }

        try {
          accumulator.accept(item.value);
        } catch (error) {
          return failBadGateway(error);
        }

        completeness.observe(item.value);
        if (item.value.type === 'message_stop') break;
      }
    } finally {
      cursor.discard();
    }

    if (!completeness.isComplete()) {
      return failBadGateway(new Error(completeness.incompleteMessage));
    }

    try {
      const assembled = accumulator.result();
      return {
        ...rest,
        http: jsonHttpResponse(assembled, back.http, { startedAt }),
      };
    } catch (error) {
      return failBadGateway(error);
    }
  },
});
