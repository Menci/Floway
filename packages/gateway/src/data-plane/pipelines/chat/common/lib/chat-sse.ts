import { firstOutputTokenSignal } from './first-output-token.ts';
import type { SelectedCandidate } from '../../../common/facts.ts';
import { allowsBody, encodedHttpResponse } from '../../../common/lib/errors.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  readNextWithKeepAlive,
  serializeSseFrame,
  type StreamFrame,
} from '../../../common/lib/streaming.ts';
import type { GatewayServices } from '../../../common/services.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import type { ManagedStream, ProducerScope, Result } from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type { ChatTargetApi, ProtocolError, ProtocolStreamError } from '@floway-dev/upstream';

const utf8 = new TextEncoder();

export const recordChatError = (
  services: Readonly<Pick<GatewayServices, 'dump'>>,
  outcome: ProtocolError,
  signal: AbortSignal,
  candidate?: SelectedCandidate,
): void => {
  if (signal.aborted) {
    services.dump?.failed(signal.reason);
    return;
  }
  services.dump?.error(
    outcome.source === 'upstream' ? 'upstream' : 'gateway',
    candidate?.upstream.id,
  );
};

export type ChatSseDoneResult =
  | readonly StreamFrame[]
  | { readonly frames?: readonly StreamFrame[]; readonly error?: ProtocolStreamError };

export interface ChatSseEncoder<Event> {
  event(event: Event): StreamFrame | readonly StreamFrame[] | null;
  error(error: ProtocolStreamError): readonly StreamFrame[];
  isInBandError?(event: Event): string | null;
  done?(): ChatSseDoneResult;
  panic?(error: unknown): readonly StreamFrame[] | undefined;
}

export interface ChatSseOptions<Event> {
  readonly protocol: ChatTargetApi;
  readonly keepAlive: SseWritableFrame;
  readonly keepAliveIntervalMs?: number;
  readonly headers?: HttpHeaders;
  readonly encoder: () => ChatSseEncoder<Event>;
}

const isStreamFrameArray = (
  value: StreamFrame | readonly StreamFrame[] | ChatSseDoneResult,
): value is readonly StreamFrame[] => Array.isArray(value);

export const encodeChatSse = <Event>(
  head: HttpResponseFact,
  source: ManagedStream<Event, ProtocolStreamError>,
  scope: Pick<ProducerScope<GatewayServices>, 'discard' | 'wrapStream'>,
  options: ChatSseOptions<NoInfer<Event>>,
): HttpResponseFact => {
  const extraHeaders: HttpHeaders = [
    ['cache-control', 'no-cache'],
    ['x-accel-buffering', 'no'],
    ...(options.headers ?? []),
  ];

  // Discard before wrapping on null-body statuses (204/205/304) so no stream body is attached.
  if (!allowsBody(head.status)) {
    scope.discard(source);
    return encodedHttpResponse(head, null, 'text/event-stream', extraHeaders);
  }

  const keepAliveBytes = utf8.encode(serializeSseFrame(options.keepAlive));
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  const body = scope.wrapStream<Event, ProtocolStreamError, Uint8Array, HttpStreamError>(
    source,
    async function* (inner, producer) {
      const cursor = producer.read(inner);
      const encoder = options.encoder();
      let observedOutput = false;

      const encodeFrame = ({ wire, frame }: StreamFrame): Result<Uint8Array, HttpStreamError> => {
        if (frame !== undefined) {
          if (
            !observedOutput
            && head.startedAt !== undefined
            && firstOutputTokenSignal(frame, options.protocol) !== null
          ) {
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
            | { readonly kind: 'item'; readonly item: IteratorResult<Result<Event, ProtocolStreamError>, void> }
            | { readonly kind: 'panic'; readonly error: unknown }
            | undefined;

          for await (const step of readNextWithKeepAlive(cursor, producer.signal, keepAliveBytes, keepAliveIntervalMs)) {
            if (step.kind === 'keepalive') {
              yield { ok: true, value: step.bytes };
              continue;
            }
            stepResult = step;
          }

          if (stepResult === undefined) {
            throw new Error('Keep-alive reader ended without yielding an item or panic');
          }
          if (stepResult.kind === 'panic') throw stepResult.error;

          if (stepResult.item.done) {
            const doneResult = encoder.done?.();
            if (doneResult !== undefined) {
              if (isStreamFrameArray(doneResult)) {
                for (const frame of doneResult) yield encodeFrame(frame);
              } else if (doneResult.error !== undefined) {
                if (producer.signal.aborted) {
                  yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                  return;
                }
                producer.services.dump?.failed(doneResult.error.cause);
                for (const frame of encoder.error(doneResult.error)) yield encodeFrame(frame);
              } else {
                for (const frame of doneResult.frames ?? []) yield encodeFrame(frame);
              }
            }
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

          const inBandErrorMessage = encoder.isInBandError?.(item.value) ?? null;
          if (inBandErrorMessage !== null) {
            producer.services.dump?.failed(inBandErrorMessage);
            cursor.discard();
            return;
          }
        }
      } catch (panic) {
        if (!producer.signal.aborted && encoder.panic !== undefined) {
          const panicFrames = encoder.panic(panic);
          if (panicFrames !== undefined && panicFrames.length > 0) {
            producer.log.withError(panic).error('Mid-stream panic while encoding chat SSE stream');
            producer.services.dump?.failed(panic);
            for (const frame of panicFrames) yield encodeFrame(frame);
            cursor.discard();
            return;
          }
        }
        throw panic;
      }
    },
  );

  return encodedHttpResponse(head, body, 'text/event-stream', extraHeaders);
};
