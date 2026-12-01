import { gatewayFactsFor, type SelectedCandidate } from '../facts.ts';
import {
  allowsBody,
  encodedHttpResponse,
  errorHttpResponse,
  jsonHttpResponse,
  localHttpHead,
} from '../lib/errors.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  readNextWithKeepAlive,
  serializeSseFrame,
  type StreamFrame,
} from '../lib/streaming.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type Result } from '@floway-dev/pipeline';
import { sseCommentFrame, type ProtocolFrame, type SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  ProtocolError,
  ProtocolStreamError,
  UpstreamEvent,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamResult,
} from '@floway-dev/upstream';

const utf8 = new TextEncoder();

export interface SseStreamEncoder<Event> {
  event(event: Event): StreamFrame | readonly StreamFrame[] | null;
  error(error: ProtocolStreamError): readonly StreamFrame[];
  done?(): readonly StreamFrame[];
  panic?(error: unknown): readonly StreamFrame[] | undefined;
}

export interface EncodeSseOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly stream: (context: { readonly http: HttpResponseFact }) => SseStreamEncoder<UpstreamEvent<Op>>;
  readonly encodeResult?: (result: UpstreamResult<Op>, http: HttpResponseFact) => HttpResponseFact;
  readonly encodeError?: (error: ProtocolError, http: HttpResponseFact | null, aborted: boolean) => HttpResponseFact;
  readonly isFirstOutput?: (frame: ProtocolFrame<unknown>) => boolean;
  readonly keepAlive?: SseWritableFrame | null;
  readonly keepAliveIntervalMs?: number;
  readonly headers?: HttpHeaders;
  readonly streamContentType?: string;
}

const isStreamFrameArray = (
  value: StreamFrame | readonly StreamFrame[],
): value is readonly StreamFrame[] => Array.isArray(value);

const enforceNullBodyStatus = (response: HttpResponseFact): HttpResponseFact =>
  allowsBody(response.status) || response.body === null
    ? response
    : { ...response, body: null };

export const createEncodeSseStage = <Op extends UpstreamOperation>(
  options: EncodeSseOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  const streamContentType = options.streamContentType ?? 'text/event-stream';
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;
  const keepAliveBytes = options.keepAlive === null
    ? null
    : utf8.encode(serializeSseFrame(options.keepAlive ?? sseCommentFrame('keepalive')));

  return defineStage({
    name: options.name ?? 'encode-sse',
    through: {
      request: { needs: {}, provides: {}, consumes: [] },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          candidate: optional<SelectedCandidate>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome'],
      },
    },
    async execute(facts, scope) {
      const { http, outcome, ...rest } = await scope.next(facts);

      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          scope.services.dump?.failed(scope.signal.reason);
        } else {
          scope.services.dump?.error(
            outcome.source === 'upstream' ? 'upstream' : 'gateway',
            rest.candidate?.upstream.id,
          );
        }
        const encoded = options.encodeError !== undefined
          ? options.encodeError(outcome, http, scope.signal.aborted)
          : errorHttpResponse(http, outcome, scope.signal.aborted);
        return { ...rest, http: enforceNullBodyStatus(encoded) };
      }

      const head = http ?? localHttpHead(200);
      if (outcome.kind === 'result') {
        if (options.encodeResult !== undefined) {
          return { ...rest, http: enforceNullBodyStatus(options.encodeResult(outcome.result, head)) };
        }
        const encoded = outcome.result instanceof Uint8Array
          ? encodedHttpResponse(head, allowsBody(head.status) ? outcome.result : null)
          : jsonHttpResponse(head, outcome.result);
        return { ...rest, http: enforceNullBodyStatus(encoded) };
      }

      const extraHeaders: HttpHeaders = [
        ['cache-control', 'no-cache'],
        ['x-accel-buffering', 'no'],
        ...(options.headers ?? []),
      ];

      // Null-body statuses (204/205/304) must discard the stream BEFORE
      // creating a wrapped ManagedStream so no body is attached.
      if (!allowsBody(head.status)) {
        scope.discard(outcome.stream);
        return { ...rest, http: encodedHttpResponse(head, null, streamContentType, extraHeaders) };
      }

      const body = scope.wrapStream<UpstreamEvent<Op>, ProtocolStreamError, Uint8Array, HttpStreamError>(
        outcome.stream,
        async function* (inner, producer) {
          const cursor = producer.read(inner);
          const encoder = options.stream({ http: head });
          let observedOutput = false;

          const encodeFrame = ({ wire, frame }: StreamFrame): Result<Uint8Array, HttpStreamError> => {
            if (frame !== undefined) {
              if (!observedOutput && head.startedAt !== undefined && options.isFirstOutput?.(frame)) {
                producer.services.dump?.firstOutput(head.startedAt);
                observedOutput = true;
              }
              producer.services.dump?.clientFrame(frame);
            }
            return { ok: true, value: utf8.encode(serializeSseFrame(wire)) };
          };

          try {
            while (true) {
              let stepResult:
                | { readonly kind: 'item'; readonly item: IteratorResult<Result<UpstreamEvent<Op>, ProtocolStreamError>, void> }
                | { readonly kind: 'panic'; readonly error: unknown }
                | undefined;

              if (keepAliveBytes !== null) {
                for await (const step of readNextWithKeepAlive(cursor, producer.signal, keepAliveBytes, keepAliveIntervalMs)) {
                  if (step.kind === 'keepalive') {
                    yield { ok: true, value: step.bytes };
                    continue;
                  }
                  stepResult = step;
                }
              } else {
                try {
                  stepResult = { kind: 'item', item: await cursor.next() };
                } catch (error) {
                  stepResult = { kind: 'panic', error };
                }
              }

              if (stepResult === undefined) return;
              if (stepResult.kind === 'panic') throw stepResult.error;
              if (stepResult.item.done) {
                for (const frame of encoder.done?.() ?? []) yield encodeFrame(frame);
                return;
              }

              const item = stepResult.item.value;
              if (!item.ok) {
                if (producer.signal.aborted) {
                  yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                  return;
                }
                producer.services.dump?.failed(item.error.cause);
                for (const frame of encoder.error(item.error)) yield encodeFrame(frame);
                return;
              }

              const rendered = encoder.event(item.value);
              if (rendered !== null) {
                if (isStreamFrameArray(rendered)) {
                  for (const frame of rendered) yield encodeFrame(frame);
                } else {
                  yield encodeFrame(rendered);
                }
              }
            }
          } catch (panic) {
            if (!producer.signal.aborted && encoder.panic !== undefined) {
              const panicFrames = encoder.panic(panic);
              if (panicFrames !== undefined && panicFrames.length > 0) {
                producer.log.withError(panic).error('Mid-stream panic while encoding HTTP stream');
                producer.services.dump?.failed(panic);
                for (const frame of panicFrames) yield encodeFrame(frame);
                producer.discard(inner);
                return;
              }
            }
            throw panic;
          }
        },
      );

      return { ...rest, http: encodedHttpResponse(head, body, streamContentType, extraHeaders) };
    },
  });
};
