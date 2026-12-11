import type { Context } from 'hono';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';

import { prepareSseResponse } from './upstream-response.ts';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type { HttpHead } from '@floway-dev/upstream';

export const DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS = 15_000;

interface SseFinished {
  type: 'completed' | 'protocol-error';
  trailer?: readonly string[];
}

type SseEnd = SseFinished | { type: 'premature-eof'; error: Error };

export interface SseProtocol<T> {
  encode: (input: T) => { wire: string | null; end?: SseEnd };
  eof: () => SseEnd;
  failure: (error: unknown) => readonly [string, ...string[]];
}

export type SseOutcome =
  | { type: 'completed' | 'protocol-error' | 'cancelled' }
  | { type: 'source-error' | 'premature-eof' | 'egress-error'; error: unknown };

interface SseStreamOptions<T> {
  http?: HttpHead | undefined;
  events: AsyncIterable<T>;
  protocol: SseProtocol<T>;
  // Written after every idle interval. Each protocol picks a frame its
  // clients skip; an SSE comment is not one for every client.
  keepAlive: SseWritableFrame;
  downstreamAbortController: AbortController | undefined;
  settle: (outcome: SseOutcome) => void | Promise<void>;
}

export interface EarlySseErrorOutcome {
  readonly frames: readonly string[];
  readonly settle: () => void | Promise<void>;
}

export type EarlySseResolution<T> =
  | {
    readonly type: 'stream';
    readonly events: AsyncIterable<T>;
    readonly protocol: SseProtocol<T>;
    readonly settle: (outcome: SseOutcome) => void | Promise<void>;
  }
  | ({ readonly type: 'error' } & EarlySseErrorOutcome);

export interface EarlySseStreamOptions<T, TSource> {
  http?: HttpHead | undefined;
  keepAlive: SseWritableFrame;
  downstreamAbortController: AbortController | undefined;
  open: () => Promise<TSource>;
  resolve: (source: TSource) => EarlySseResolution<T> | Promise<EarlySseResolution<T>>;
  onOpenError: (error: unknown) => EarlySseErrorOutcome;
  onCancelledBeforeOpen?: (source: TSource) => void | Promise<void>;
  onCancelledDuringOpen?: () => void | Promise<void>;
}

type NextFrame<T> = { type: 'frame'; result: IteratorResult<T> } | { type: 'source-error'; error: unknown };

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

const drainSse = async <T>(
  stream: SSEStreamingApi,
  { events, protocol, downstreamAbortController }: SseStreamOptions<T>,
  keepAliveWire: string,
): Promise<SseOutcome> => {
  let iterator: AsyncIterator<T> | undefined;
  let wake: (() => void) | undefined;
  let egressFailed = false;
  const disconnected = () => stream.aborted || stream.closed;
  const write = async (wire: string): Promise<void> => {
    if (!disconnected()) await stream.write(wire);
  };
  stream.onAbort(() => {
    downstreamAbortController?.abort();
    wake?.();
  });

  // Keep one listener on the pending read even when several heartbeats elapse.
  const read = async (source: AsyncIterator<T>): Promise<NextFrame<T> | undefined> => {
    let next: NextFrame<T> | undefined;
    const ready = (value: NextFrame<T>) => {
      next = value;
      wake?.();
    };
    void Promise.resolve().then(() => source.next()).then(
      result => ready({ type: 'frame', result }),
      error => ready({ type: 'source-error', error }),
    );
    while (!next && !disconnected()) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (!next) await write(keepAliveWire);
    }
    return disconnected() ? undefined : next;
  };

  const fail = async (error: unknown, type: 'source-error' | 'premature-eof' = 'source-error'): Promise<SseOutcome> => {
    if (disconnected()) return { type: 'cancelled' };
    try {
      for (const wire of protocol.failure(error)) await write(wire);
    } catch (egressError) {
      throw new AggregateError([error, egressError], 'Failed to send the SSE failure', { cause: error });
    }
    return { type, error };
  };

  const finish = async (end: SseEnd): Promise<SseOutcome> => {
    if (end.type === 'premature-eof') return await fail(end.error, end.type);
    for (const wire of end.trailer ?? []) await write(wire);
    return { type: end.type };
  };

  const closeIterator = async (source: AsyncIterator<T>) => {
    try {
      await source.return?.();
    } catch (error) {
      console.error('Failed to close the SSE source iterator:', error);
    }
  };

  try {
    if (disconnected()) return { type: 'cancelled' };
    try {
      iterator = events[Symbol.asyncIterator]();
    } catch (error) {
      return await fail(error);
    }
    while (true) {
      if (disconnected()) return { type: 'cancelled' };
      const next = await read(iterator);
      if (!next || disconnected()) return { type: 'cancelled' };
      if (next.type === 'source-error') return await fail(next.error);
      if (next.result.done) {
        iterator = undefined;
        let end: SseEnd;
        try {
          end = protocol.eof();
        } catch (error) {
          return await fail(error);
        }
        return await finish(end);
      }

      let output: ReturnType<SseProtocol<T>['encode']>;
      try {
        output = protocol.encode(next.result.value);
      } catch (error) {
        return await fail(error);
      }
      if (output.wire !== null) await write(output.wire);
      if (output.end) return await finish(output.end);
    }
  } catch (error) {
    egressFailed = true;
    downstreamAbortController?.abort(error);
    console.error('SSE egress failed:', error);
    return { type: 'egress-error', error };
  } finally {
    if (iterator) {
      const stopped = closeIterator(iterator);
      if (disconnected() || egressFailed) void stopped;
      else await stopped;
    }
  }
};

export const serveSse = <T>(c: Context, options: SseStreamOptions<T>): Response => {
  const keepAliveWire = serializeSseFrame(options.keepAlive);
  prepareSseResponse(c, options.http);
  return streamSSE(c, async stream => {
    const outcome = await drainSse(stream, options, keepAliveWire);
    await options.settle(outcome);
  });
};

// Commits HTTP 200 SSE immediately before awaiting upstream I/O so clients and
// edge proxies never time out waiting for response headers during slow prefill,
// thinking, or candidate failover. Writes one protocol-safe keep-alive frame
// immediately (forcing proxies and Cloudflare Workers to flush headers even
// before the first upstream byte) and repeats it on the standard idle interval
// until the upstream opens or fails.
export const serveEarlySse = <T, TSource>(
  c: Context,
  options: EarlySseStreamOptions<T, TSource>,
): Response => {
  const keepAliveWire = serializeSseFrame(options.keepAlive);
  prepareSseResponse(c, options.http);
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async stream => {
    let wake: (() => void) | undefined;
    const disconnected = () => stream.aborted || stream.closed;
    const write = async (wire: string): Promise<void> => {
      if (!disconnected()) await stream.write(wire);
    };
    stream.onAbort(() => {
      options.downstreamAbortController?.abort();
      wake?.();
    });

    if (disconnected()) {
      await options.onCancelledDuringOpen?.();
      return;
    }

    try {
      await write(keepAliveWire);
    } catch (error) {
      options.downstreamAbortController?.abort(error);
      console.error('SSE early prelude write failed:', error);
      await options.onCancelledDuringOpen?.();
      return;
    }

    type OpenOutcome = { type: 'ok'; source: TSource } | { type: 'error'; error: unknown };
    let opened: OpenOutcome | undefined;
    const openPromise = Promise.resolve().then(() => options.open()).then(
      source => ({ type: 'ok' as const, source }),
      error => ({ type: 'error' as const, error }),
    );
    void openPromise.then(result => {
      opened = result;
      wake?.();
    });

    while (!opened && !disconnected()) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (!opened && !disconnected()) {
        try {
          await write(keepAliveWire);
        } catch (error) {
          options.downstreamAbortController?.abort(error);
          console.error('SSE early keepalive write failed:', error);
          break;
        }
      }
    }

    if (disconnected()) {
      void openPromise.then(async result => {
        if (result.type === 'ok') await options.onCancelledBeforeOpen?.(result.source);
      }).catch(error => {
        console.error('Failed to release cancelled early SSE source:', error);
      });
      await options.onCancelledDuringOpen?.();
      return;
    }

    const renderEarlyFailure = async (failure: EarlySseErrorOutcome): Promise<void> => {
      try {
        for (const wire of failure.frames) await write(wire);
      } catch (egressError) {
        options.downstreamAbortController?.abort(egressError);
        console.error('SSE early error write failed:', egressError);
      }
      await failure.settle();
    };

    if (opened!.type === 'error') {
      await renderEarlyFailure(options.onOpenError(opened!.error));
      return;
    }

    let resolved: EarlySseResolution<T>;
    try {
      resolved = await options.resolve(opened!.source);
    } catch (error) {
      await renderEarlyFailure(options.onOpenError(error));
      return;
    }

    if (resolved.type === 'error') {
      await renderEarlyFailure(resolved);
      return;
    }

    const outcome = await drainSse(stream, {
      events: resolved.events,
      protocol: resolved.protocol,
      keepAlive: options.keepAlive,
      downstreamAbortController: options.downstreamAbortController,
      settle: resolved.settle,
    }, keepAliveWire);
    await resolved.settle(outcome);
  });
};
