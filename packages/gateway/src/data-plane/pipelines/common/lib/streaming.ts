import { openaiInternalErrorPayload } from './errors.ts';
import type { Result, StreamCursor } from '@floway-dev/pipeline';
import { eventFrame, isJsonObject, sseFrame, type ProtocolFrame, type SseWritableFrame } from '@floway-dev/protocols/common';
import { toInternalDebugError, type ProtocolStreamError } from '@floway-dev/upstream';

export const DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;

export const serializeSseFrame = (frame: SseWritableFrame): string => {
  if (frame.type === 'sse-raw') return frame.data;
  if (frame.type === 'sse-comment') {
    return `${frame.comment.split(/\r\n|\r|\n/).map(line => `: ${line}`).join('\n')}\n\n`;
  }
  if (frame.event !== undefined && /[\r\n]/.test(frame.event)) {
    throw new Error('SSE event name cannot contain CR or LF');
  }
  const event = frame.event ? `event: ${frame.event}\n` : '';
  const data = frame.data.split(/\r\n|\r|\n/).map(line => `data: ${line}`).join('\n');
  return `${event}${data}\n\n`;
};

export interface StreamFrame {
  readonly wire: SseWritableFrame;
  readonly frame?: ProtocolFrame<unknown>;
}

export const clientFrame = (event: unknown, wire: SseWritableFrame): StreamFrame => ({
  frame: eventFrame(event),
  wire,
});

export const isNativeOpenAISseError = (event: unknown, eventName: string | undefined): boolean =>
  eventName === 'error'
  || (isJsonObject(event) && (event.type === 'error' || isJsonObject(event.error)));

export const createOpenAISseWireEncoder = <
  Item extends { readonly eventName?: string; readonly data: unknown },
>() => ({
  event: (item: Item): StreamFrame => clientFrame(item.data, sseFrame(JSON.stringify(item.data), item.eventName)),
  error: (error: ProtocolStreamError): readonly StreamFrame[] => {
    if (error.kind === 'protocol' && error.event !== undefined && isNativeOpenAISseError(error.event, error.eventName)) {
      return [clientFrame(error.event, sseFrame(JSON.stringify(error.event), error.eventName))];
    }
    const payload = openaiInternalErrorPayload(toInternalDebugError(error.cause));
    return [clientFrame(payload, sseFrame(JSON.stringify(payload)))];
  },
  panic: (error: unknown): readonly StreamFrame[] => {
    const payload = openaiInternalErrorPayload(toInternalDebugError(error));
    return [clientFrame(payload, sseFrame(JSON.stringify(payload)))];
  },
});

export type KeepAliveReadStep<Event, Error> =
  | { readonly kind: 'keepalive'; readonly bytes: Uint8Array }
  | { readonly kind: 'item'; readonly item: IteratorResult<Result<Event, Error>, void> }
  | { readonly kind: 'panic'; readonly error: unknown };

// Keep a single cursor.next() read pending across keepalive ticks, clearing the
// timer immediately and ceasing keepalive emission the moment signal aborts.
export const readNextWithKeepAlive = async function* <Event, Error>(
  cursor: StreamCursor<Event, Error>,
  signal: AbortSignal,
  keepAliveBytes: Uint8Array,
  intervalMs: number = DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
): AsyncGenerator<KeepAliveReadStep<Event, Error>, void, unknown> {
  type Settled =
    | { readonly kind: 'item'; readonly item: IteratorResult<Result<Event, Error>, void> }
    | { readonly kind: 'panic'; readonly error: unknown };

  const read: { result?: Settled; wake?: () => void } = {};
  const ready = (result: Settled): void => {
    read.result = result;
    read.wake?.();
  };
  void cursor.next().then(
    item => ready({ kind: 'item', item }),
    error => ready({ kind: 'panic', error }),
  );

  while (read.result === undefined) {
    if (signal.aborted) {
      await new Promise<void>(resolve => {
        if (read.result !== undefined) {
          resolve();
          return;
        }
        read.wake = resolve;
      });
      delete read.wake;
      break;
    }

    let timedOut = false;
    await new Promise<void>(resolve => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, intervalMs);
      read.wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    delete read.wake;

    if (read.result === undefined && timedOut && !signal.aborted) {
      yield { kind: 'keepalive', bytes: keepAliveBytes };
    }
  }

  yield read.result!;
};
