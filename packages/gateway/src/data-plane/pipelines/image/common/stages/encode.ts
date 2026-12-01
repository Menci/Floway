import type { OpenAIImagesOperation } from './compute-usage.ts';
import { gatewayOperationFacts, type SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import { openaiInternalErrorPayload, renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../common/lib/sse.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, isJsonObject, sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import { toInternalDebugError, type UpstreamOutcome } from '@floway-dev/upstream';

export const createOpenAIImagesEncodeStage = <Op extends OpenAIImagesOperation>(name: string) =>
  gatewayOperationFacts<Op>().defineStage({
    name,
    through: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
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

      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          return {
            ...rest,
            http: {
              status: 499,
              headers: [],
              body: new Uint8Array(),
              startedAt: back.http?.startedAt ?? performance.now(),
            },
          };
        }
        scope.services.dump?.error(
          outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
          back.selectedCandidate?.upstream.id,
        );
        const rendered = renderProtocolError(outcome.error, back.http, 'openai');
        return {
          ...rest,
          http: {
            status: rendered.status,
            headers: rendered.headers,
            body: rendered.body,
            startedAt: back.http?.startedAt ?? performance.now(),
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
            startedAt: back.http?.startedAt ?? performance.now(),
          },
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
        http: {
          status: 200,
          headers: mergeForwardedHttpHeaders(
            [
              ['content-type', 'text/event-stream; charset=utf-8'],
              ['cache-control', 'no-cache'],
            ],
            back.http?.headers,
          ),
          body,
          startedAt: back.http?.startedAt ?? performance.now(),
        },
      };
    },
  });
