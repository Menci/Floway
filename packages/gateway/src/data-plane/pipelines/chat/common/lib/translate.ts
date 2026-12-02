import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import type { GatewayServices } from '../../../common/services.ts';
import {
  headersFromWeb,
  headersToWeb,
  type HttpResponseFact,
  type HttpStreamError,
} from '@floway-dev/http';
import type { ManagedStream, ProducerScope } from '@floway-dev/pipeline';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import type { ProtocolError } from '@floway-dev/upstream';

// Streams translated source protocol events directly from a target protocol
// stream, propagating upstream terminal Err values ahead of translator EOF.
export const translateEventStream = <TargetEvent, SourceEvent>(
  inner: ManagedStream<TargetEvent, ProtocolStreamError<HttpStreamError>>,
  scope: ProducerScope<GatewayServices>,
  translateEvents: (events: AsyncIterable<TargetEvent>) => AsyncIterable<SourceEvent>,
): ManagedStream<SourceEvent, ProtocolStreamError<HttpStreamError>> =>
  scope.wrapStream<TargetEvent, ProtocolStreamError<HttpStreamError>, SourceEvent, ProtocolStreamError<HttpStreamError>>(
    inner,
    async function* (source, producer) {
      const cursor = producer.read(source);
      let terminalError: ProtocolStreamError<HttpStreamError> | undefined;
      let sourceFinished = false;

      const targetIterable: AsyncIterable<TargetEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const step = await cursor.next();
            if (step.done) {
              sourceFinished = true;
              return { done: true, value: undefined };
            }
            if (!step.value.ok) {
              terminalError = step.value.error;
              return { done: true, value: undefined };
            }
            return { done: false, value: step.value.value };
          },
        }),
      };

      try {
        for await (const translated of translateEvents(targetIterable)) {
          if (terminalError !== undefined) {
            // Suppress any synthetic EOF event emitted after an upstream Err.
            yield { ok: false, error: terminalError };
            return;
          }
          yield { ok: true, value: translated };
        }
      } catch (error) {
        if (terminalError !== undefined) {
          // A translator's EOF completeness check may throw after targetIterable
          // ended because of an upstream terminal Err; surface the upstream Err.
          yield { ok: false, error: terminalError };
          return;
        }
        throw error;
      }

      if (terminalError !== undefined) {
        yield { ok: false, error: terminalError };
        return;
      }

      if (!sourceFinished) {
        cursor.discard();
      }
    },
  );

export const rewriteTranslatedUpstreamError = (
  error: ProtocolError,
  http: HttpResponseFact | null,
  translateError: TranslateTrip<unknown, unknown, unknown>['error'],
): ProtocolError => {
  if (error.source !== 'upstream') return error;
  const status = error.status ?? http?.status;
  if (status === undefined) return error;

  const headers = error.headers ?? http?.headers ?? [];
  const bodyBytes = typeof error.body === 'string'
    ? encodeUtf8(error.body)
    : encodeUtf8(JSON.stringify(error.body));

  const rewritten = translateError(status, headersToWeb(headers), bodyBytes);
  if (rewritten === undefined) return error;

  return {
    source: 'upstream',
    status: rewritten.status,
    headers: headersFromWeb(rewritten.headers),
    body: typeof rewritten.body === 'string'
      ? rewritten.body
      : isJsonObject(rewritten.body) || Array.isArray(rewritten.body)
        ? rewritten.body
        : JSON.stringify(rewritten.body),
  };
};
