import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import type { GatewayServices } from '../../../common/services.ts';
import {
  headersFromWeb,
  headersToWeb,
  type HttpResponseFact,
  type HttpStreamError,
} from '@floway-dev/http';
import type { ManagedStream, ProducerScope } from '@floway-dev/pipeline';
import {
  isJsonObject,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import type { ProtocolError } from '@floway-dev/upstream';

const isResponsesPolicyRefusalFailedEvent = (failed: JsonObject): boolean => {
  const response = failed.response;
  if (!isJsonObject(response) || !isJsonObject(response.error)) return false;
  const code = response.error.code;
  return code === 'bio_policy' || code === 'cyber_policy';
};

// Extracts translatable upstream protocol wire error events carried on a
// terminal `ProtocolDecodeError`. Non-wire decode failures (malformed JSON,
// schema mismatches, missing terminal) return `[]` so they propagate directly
// as terminal `Err` items without entering the translator.
export const extractWireErrorEvents = (
  error: ProtocolStreamError<HttpStreamError>,
): readonly JsonObject[] => {
  if (error.kind !== 'protocol' || error.event === undefined) return [];
  const event = error.event;

  // OpenAI Responses composite SSE failure wrapper (`{ notification?, failed? }`).
  // Prefer `failed` when carrying `bio_policy`/`cyber_policy` so the translator
  // converts it into a structured refusal instead of short-circuiting on a
  // preceding generic `error` notification.
  if (typeof event.type !== 'string' && !isJsonObject(event.error)) {
    const failed = isJsonObject(event.failed) ? event.failed : undefined;
    const notification = isJsonObject(event.notification) ? event.notification : undefined;
    if (failed !== undefined && isResponsesPolicyRefusalFailedEvent(failed)) {
      return [failed];
    }
    if (notification !== undefined) return [notification];
    if (failed !== undefined) return [failed];
    return [];
  }

  if (
    error.eventName === 'error'
    || event.type === 'error'
    || event.type === 'response.failed'
    || isJsonObject(event.error)
  ) {
    return [event];
  }

  return [];
};

// Streams translated source protocol events directly from a target protocol
// stream without ProtocolFrame/DoneFrame bridge wrapping. Upstream protocol
// wire error events carried on terminal Err items are fed into `translateEvents`
// so cross-protocol streaming wire errors and policy refusals translate cleanly,
// while non-wire transport/decode Err items terminate directly without throwing
// sentinel exceptions for control flow.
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
      let wireErrorQueue: TargetEvent[] | undefined;
      let wireErrorFed = false;
      let emittedAfterWireError = false;
      let sourceFinished = false;

      const targetIterable: AsyncIterable<TargetEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (wireErrorQueue !== undefined) {
              if (wireErrorQueue.length > 0) {
                wireErrorFed = true;
                return { done: false, value: wireErrorQueue.shift()! };
              }
              return { done: true, value: undefined };
            }
            const step = await cursor.next();
            if (step.done) {
              sourceFinished = true;
              return { done: true, value: undefined };
            }
            if (!step.value.ok) {
              terminalError = step.value.error;
              const wireEvents = extractWireErrorEvents(terminalError);
              if (wireEvents.length > 0) {
                wireErrorQueue = wireEvents.slice(1) as TargetEvent[];
                wireErrorFed = true;
                return { done: false, value: wireEvents[0] as TargetEvent };
              }
              return { done: true, value: undefined };
            }
            return { done: false, value: step.value.value };
          },
        }),
      };

      try {
        for await (const translated of translateEvents(targetIterable)) {
          if (terminalError !== undefined && !wireErrorFed) {
            // Suppress any synthetic EOF event emitted after a non-wire Err.
            yield { ok: false, error: terminalError };
            return;
          }
          if (wireErrorFed) {
            emittedAfterWireError = true;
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

      if (terminalError !== undefined && !emittedAfterWireError) {
        yield { ok: false, error: terminalError };
        return;
      }

      if (!sourceFinished && terminalError === undefined) {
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
