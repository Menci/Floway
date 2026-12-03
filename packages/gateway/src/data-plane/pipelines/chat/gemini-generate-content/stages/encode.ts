import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  abortedHttpResponse,
  badGatewayHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
  sseHttpResponse,
} from '../../../common/lib/encode-response.ts';
import {
  geminiInternalErrorPayload,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorResponse,
} from '../../../common/lib/error-envelope.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  geminiGenerateContentHttpFacts,
  type GeminiGenerateContentDelivery,
} from '../../common/facts.ts';
import { DEFAULT_MAX_COLLECTED_RESPONSE_BYTES } from '../../common/lib/json-bytes.ts';
import { createGeminiGenerateContentCompletenessValidator } from '../../common/lib/stream-completeness.ts';
import { collectGeminiGenerateContentStream } from '../lib/collect.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  eventFrame,
  sseRawFrame,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentProtocolFrameToSSEFrame,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentTerminalEvent,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export interface GeminiGenerateContentEncodeStageOptions {
  readonly maxCollectionBytes?: number;
  readonly keepAliveIntervalMs?: number;
}

const errorCauseFromStreamError = (err: ProtocolStreamError<HttpStreamError>): unknown =>
  err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message));

export const createGeminiGenerateContentEncodeStage = (
  options?: GeminiGenerateContentEncodeStageOptions,
) => geminiGenerateContentHttpFacts.defineStage({
  name: 'encode:gemini-generate-content',
  through: {
    request: {
      needs: {
        delivery: required<GeminiGenerateContentDelivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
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
        http: protocolErrorHttpResponse(outcome.error, back.http, 'gemini', {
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
      const collected = await collectGeminiGenerateContentStream(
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
      if (collected.kind === 'rpc-error') {
        scope.services.dump?.failed(collected.cause);
        return {
          ...rest,
          http: jsonHttpResponse(collected.body, back.http, {
            status: googleRpcHttpStatusCode(collected.body.error.code),
            startedAt,
          }),
        };
      }
      if (collected.kind === 'overflow') {
        const message = `Upstream Gemini generateContent response exceeded ${collected.maxBytes} bytes.`;
        scope.services.dump?.failed(message);
        return {
          ...rest,
          http: protocolErrorHttpResponse(
            { source: 'upstream', status: 502, body: message },
            back.http,
            'gemini',
            { startedAt },
          ),
        };
      }
      return {
        ...rest,
        http: badGatewayHttpResponse(collected.cause, back.http, 'gemini', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          startedAt,
        }),
      };
    }

    const encodedStream = scope.wrapStream<
      GeminiGenerateContentStreamEvent,
      ProtocolStreamError<HttpStreamError>,
      Uint8Array,
      HttpStreamError
    >(outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const completeness = createGeminiGenerateContentCompletenessValidator();
      let sawError = false;
      yield* encodeSseByteStream(cursor, producer, {
        // GenerateContent defines no keep-alive event and Google's Go SDK
        // rejects SSE comment frames; an empty `\n\n` event is the only idle
        // write skipped by every official SDK.
        // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
        // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
        keepAlive: sseRawFrame('\n\n'),
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encode: event => {
          const frame = eventFrame(event);
          producer.services.dump?.clientFrame(frame);
          const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
          const frames = sse === null ? [] : [serializeSseFrame(sse)];
          if (isGeminiGenerateContentErrorEvent(event)) {
            sawError = true;
            producer.services.dump?.failed(`${event.error.status}: ${event.error.message}`);
            return { frames, done: true };
          }
          completeness.observe(event);
          if (isGeminiGenerateContentTerminalEvent(event)) {
            return { frames, done: true };
          }
          return frames;
        },
        trailer: () => {
          if (sawError || completeness.isComplete()) return [];
          const error = new Error(completeness.incompleteMessage);
          const payload = geminiInternalErrorPayload(500, toInternalDebugError(error));
          producer.services.dump?.failed(error);
          const frame = eventFrame(payload);
          producer.services.dump?.clientFrame(frame);
          return [serializeSseFrame(geminiGenerateContentProtocolFrameToSSEFrame(frame)!)];
        },
        onError: err => {
          sawError = true;
          const cause = errorCauseFromStreamError(err);
          const payload = err.kind === 'protocol' && isGeminiGenerateContentErrorResponse(err.event)
            ? err.event
            : geminiInternalErrorPayload(500, toInternalDebugError(cause));
          producer.services.dump?.failed(cause);
          const frame = eventFrame(payload);
          producer.services.dump?.clientFrame(frame);
          return [serializeSseFrame(geminiGenerateContentProtocolFrameToSSEFrame(frame)!)];
        },
        onPanic: panic => {
          const payload = geminiInternalErrorPayload(500, toInternalDebugError(panic));
          const frame = eventFrame(payload);
          producer.services.dump?.clientFrame(frame);
          return [serializeSseFrame(geminiGenerateContentProtocolFrameToSSEFrame(frame)!)];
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
