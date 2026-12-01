import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import {
  geminiInternalErrorPayload,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorResponse,
  renderProtocolError,
} from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import {
  chatOperationFacts,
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
) => chatOperationFacts<'geminiGenerateContent', GeminiGenerateContentDelivery>().defineStage({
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
      const rendered = renderProtocolError(outcome.error, back.http, 'gemini');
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
      const collected = await collectGeminiGenerateContentStream(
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
      if (collected.kind === 'rpc-error') {
        scope.services.dump?.failed(collected.cause);
        return {
          ...rest,
          http: {
            status: googleRpcHttpStatusCode(collected.body.error.code),
            headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
            body: encodeUtf8(JSON.stringify(collected.body)),
            startedAt,
          },
        };
      }
      if (collected.kind === 'overflow') {
        const message = `Upstream Gemini generateContent response exceeded ${collected.maxBytes} bytes.`;
        scope.services.dump?.failed(message);
        const rendered = renderProtocolError({ source: 'upstream', status: 502, body: message }, back.http, 'gemini');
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
      const payload = geminiInternalErrorPayload(502, toInternalDebugError(collected.cause));
      return {
        ...rest,
        http: {
          status: payload.error.code,
          headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
          body: encodeUtf8(JSON.stringify(payload)),
          startedAt,
        },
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
