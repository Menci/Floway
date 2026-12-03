import { encodeUtf8 } from './body-reader.ts';
import type { DumpAccumulator } from '../../../../dump/accumulator.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { ProducerScope, Result, StreamCursor } from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';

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

export type SseEncodeStep =
  | readonly string[]
  | { readonly frames: readonly string[]; readonly done?: boolean };

export interface EncodeSseByteStreamOptions<T, E> {
  // Written after every idle interval. Every protocol must specify the frame
  // its clients skip (e.g. an SSE comment is rejected by Google's Go SDK).
  readonly keepAlive: SseWritableFrame;
  readonly keepAliveIntervalMs?: number;
  readonly encode: (item: T) => SseEncodeStep;
  readonly trailer?: () => readonly string[];
  readonly onError: (error: E) => readonly string[];
  // Optional mid-stream panic frame renderer invoked when a live panic reaches
  // the outermost HTTP encode stage after headers were committed.
  readonly onPanic?: (panic: unknown) => readonly string[] | null;
}

type PullOutcome<T, E> =
  | { readonly kind: 'item'; readonly result: IteratorResult<Result<T, E>, void> }
  | { readonly kind: 'throw'; readonly error: unknown };

const normalizeStep = (
  step: SseEncodeStep,
): { readonly frames: readonly string[]; readonly done: boolean } =>
  Array.isArray(step)
    ? { frames: step as readonly string[], done: false }
    : {
        frames: (step as { readonly frames: readonly string[]; readonly done?: boolean }).frames,
        done: Boolean((step as { readonly done?: boolean }).done),
      };

export const encodeSseByteStream = async function* <
  T,
  E,
  S extends { readonly dump?: DumpAccumulator },
>(
  cursor: StreamCursor<T, E>,
  scope: ProducerScope<S>,
  options: EncodeSseByteStreamOptions<T, E>,
): AsyncGenerator<Result<Uint8Array, HttpStreamError>, void, unknown> {
  const keepAliveBytes = encodeUtf8(serializeSseFrame(options.keepAlive));
  const intervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  let pendingPull: Promise<IteratorResult<Result<T, E>, void>> | undefined;
  let pendingOutcome: PullOutcome<T, E> | undefined;
  let wake: (() => void) | undefined;

  // Keep a single pending cursor.next() across multiple keep-alive intervals.
  const startPull = (): void => {
    const pull = cursor.next();
    pendingPull = pull;
    pendingOutcome = undefined;
    void pull.then(
      result => {
        pendingOutcome = { kind: 'item', result };
        wake?.();
      },
      error => {
        pendingOutcome = { kind: 'throw', error };
        wake?.();
      },
    );
  };

  // Preserve any in-flight cursor.next() rejection when leaving on abort so
  // upstream panics are never silently swallowed behind the abort exit.
  const exitOnAbort = (): void => {
    if (pendingOutcome?.kind === 'throw') {
      const error = pendingOutcome.error;
      pendingPull = undefined;
      pendingOutcome = undefined;
      throw error;
    }
    if (pendingPull !== undefined && pendingOutcome === undefined) {
      const inFlight = pendingPull;
      scope.detach(async () => {
        await inFlight;
      });
    }
    pendingPull = undefined;
    pendingOutcome = undefined;
    cursor.discard();
  };

  try {
    for (;;) {
      if (scope.signal.aborted) {
        exitOnAbort();
        return;
      }

      startPull();
      while (pendingOutcome === undefined) {
        if (scope.signal.aborted) {
          exitOnAbort();
          return;
        }
        const waitResult = await new Promise<'ready' | 'tick' | 'abort'>(resolve => {
          let settled = false;
          const finish = (kind: 'ready' | 'tick' | 'abort') => {
            if (settled) return;
            settled = true;
            wake = undefined;
            clearTimeout(timer);
            scope.signal.removeEventListener('abort', onAbort);
            resolve(kind);
          };
          const onAbort = () => finish('abort');
          const timer = setTimeout(() => finish('tick'), intervalMs);
          wake = () => finish('ready');
          scope.signal.addEventListener('abort', onAbort, { once: true });
          if (pendingOutcome !== undefined) finish('ready');
          else if (scope.signal.aborted) finish('abort');
        });

        if (waitResult === 'abort') {
          exitOnAbort();
          return;
        }
        if (waitResult === 'tick' && pendingOutcome === undefined) {
          yield { ok: true, value: keepAliveBytes };
        }
      }

      const settled = pendingOutcome;
      pendingPull = undefined;
      pendingOutcome = undefined;
      if (settled.kind === 'throw') {
        throw settled.error;
      }

      const { result } = settled;
      if (result.done) {
        if (!scope.signal.aborted && options.trailer !== undefined) {
          for (const wire of options.trailer()) {
            if (wire.length > 0) yield { ok: true, value: encodeUtf8(wire) };
          }
        }
        return;
      }

      if (!result.value.ok) {
        if (!scope.signal.aborted) {
          for (const wire of options.onError(result.value.error)) {
            if (wire.length > 0) yield { ok: true, value: encodeUtf8(wire) };
          }
        }
        // Return normally without manual discard so the runtime drains any
        // remaining source tail after the terminal error frame is delivered.
        return;
      }

      const step = normalizeStep(options.encode(result.value.value));
      for (const wire of step.frames) {
        if (wire.length > 0) yield { ok: true, value: encodeUtf8(wire) };
      }
      if (step.done) {
        if (!scope.signal.aborted && options.trailer !== undefined) {
          for (const wire of options.trailer()) {
            if (wire.length > 0) yield { ok: true, value: encodeUtf8(wire) };
          }
        }
        cursor.discard();
        return;
      }
    }
  } catch (panic) {
    if (!scope.signal.aborted && options.onPanic !== undefined) {
      const panicFrames = options.onPanic(panic);
      if (panicFrames !== null) {
        scope.log.withError(panic).error('Mid-stream panic while encoding SSE response');
        scope.services.dump?.failed(panic);
        for (const wire of panicFrames) {
          if (wire.length > 0) yield { ok: true, value: encodeUtf8(wire) };
        }
        cursor.discard();
        return;
      }
    }
    throw panic;
  }
};
