import { gatewayOperationFacts, type SelectedCandidate } from '../../../common/facts.ts';
import {
  bytesHttpResponse,
  protocolErrorHttpResponse,
  sseHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/error-envelope.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, isJsonObject, sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export const openaiAudioTranscriptionsEncodeStage =
  gatewayOperationFacts<'openaiAudioTranscriptions'>().defineStage({
    name: 'encode:openai-audio-transcriptions',
    through: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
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
        const upstreamContentType = back.http !== null ? getHeader(back.http.headers, 'content-type') : undefined;
        return {
          ...rest,
          http: bytesHttpResponse(outcome.value, back.http, {
            ...(upstreamContentType !== undefined ? { contentType: upstreamContentType } : {}),
            startedAt,
          }),
        };
      }

      scope.services.dump?.setWantsStream(true);
      const selectedUpstreamId = back.selectedCandidate?.upstream.id;
      const body = scope.wrapStream(outcome.stream, (inner, producer) =>
        encodeSseByteStream(producer.read(inner), producer, {
          keepAlive: sseCommentFrame('keepalive'),
          encode: item => {
            producer.services.dump?.clientFrame(eventFrame(item.data));
            return [serializeSseFrame(sseFrame(JSON.stringify(item.data), item.eventName))];
          },
          onError: error => {
            if (
              error.kind === 'protocol'
              && error.event !== undefined
              && (error.eventName === 'error' || error.event.type === 'error' || isJsonObject(error.event.error))
            ) {
              producer.services.dump?.clientFrame(eventFrame(error.event));
              producer.services.dump?.error('upstream', selectedUpstreamId);
              return [serializeSseFrame(sseFrame(JSON.stringify(error.event), error.eventName))];
            }
            const cause = error.kind === 'protocol'
              ? error.cause
              : (error.cause ?? new Error(error.message));
            const payload = openaiInternalErrorPayload(toInternalDebugError(cause));
            producer.services.dump?.clientFrame(eventFrame(payload));
            producer.services.dump?.failed(cause);
            return [serializeSseFrame(sseFrame(JSON.stringify(payload)))];
          },
          onPanic: panic => {
            const payload = openaiInternalErrorPayload(toInternalDebugError(panic));
            producer.services.dump?.clientFrame(eventFrame(payload));
            return [serializeSseFrame(sseFrame(JSON.stringify(payload)))];
          },
        }));

      return {
        ...rest,
        http: sseHttpResponse(body, back.http, {
          contentType: 'text/event-stream; charset=utf-8',
          startedAt,
        }),
      };
    },
  });
