import { serializeHttpRequestBody } from './body.ts';
import {
  abortedHttpTransportFailure,
  type HttpCapture,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OutboundHttpRequest,
} from './types.ts';
import {
  isFailoverTransportError,
  isReplayableBody,
  type Fetcher,
  type FetchInit,
  type ReplayableBody,
} from '@floway-dev/http';
import {
  headersFromWebHeaders,
  unwrapSecret,
  type HttpHeaders,
} from '@floway-dev/pipeline';

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

interface ReplayableBodyTee {
  readonly wireBody: ReplayableBody;
  readonly captureBody: ReadableStream<Uint8Array>;
  readonly onCaptureAttached: () => void;
  readonly detachUnopenedWire: () => void;
  readonly abortCapture: () => void;
}

// Lockstep tee over a `ReplayableBody` so `sendHttp` preserves streaming wire
// upload with exact `contentLength` while feeding `HttpCapture` without
// materializing the request body into memory or unbounded `tee()` queues.
//
// - When the capture callback locks `captureBody` synchronously, the first
//   `wireBody.open()` drives `source` one chunk at a time in lockstep with
//   `captureBody`.
// - When the capture callback leaves `captureBody` unlocked (e.g. metadata-only
//   spies), wire streams directly from `source` with zero coordination overhead
//   and `captureBody` falls back to a lazy stream from `source.open()`.
// - If the wire stream cancels mid-upload (e.g. proxy fallback) or never opens
//   (e.g. dial failure), `captureBody` drains the remaining bytes from `source`
//   and any subsequent `wireBody.open()` streams a fresh copy from `source`.
type WireState = 'unopened' | 'open' | 'closed' | 'detached';
type CaptureState = 'active' | 'detached' | 'closed';

const teeReplayableBody = (source: ReplayableBody): ReplayableBodyTee => {
  let openCount = 0;
  let wireState: WireState = 'unopened';
  let captureState: CaptureState = 'active';
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let pendingSourceRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let sourceDone = false;
  let sourceError: { readonly value: unknown } | null = null;
  let captureController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let captureWaiting = false;
  let resolveCaptureReady: (() => void) | null = null;
  let resolveCapturePullWait: (() => void) | null = null;

  // Helpers read closure-mutated state after `await` boundaries without stale narrowing.
  const currentWireState = (): WireState => wireState;
  const currentCaptureState = (): CaptureState => captureState;
  const isCaptureWaiting = (): boolean => captureWaiting;
  const currentSourceError = (): { readonly value: unknown } | null => sourceError;

  const wakeWire = (): void => {
    const resolve = resolveCaptureReady;
    resolveCaptureReady = null;
    resolve?.();
  };

  const wakeCapture = (): void => {
    const resolve = resolveCapturePullWait;
    resolveCapturePullWait = null;
    resolve?.();
  };

  const ensureSourceReader = (): ReadableStreamDefaultReader<Uint8Array> => {
    sourceReader ??= source.open().getReader();
    return sourceReader;
  };

  const releaseSourceReader = (): void => {
    if (sourceReader === null) return;
    const reader = sourceReader;
    sourceReader = null;
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  };

  const cancelSourceReader = async (reason?: unknown): Promise<void> => {
    if (sourceReader === null) return;
    const reader = sourceReader;
    sourceReader = null;
    try {
      await reader.cancel(reason);
    } catch {
      // Underlying source already closed or errored.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    }
  };

  const closeCapture = (): void => {
    if (captureState === 'closed') return;
    captureState = 'closed';
    captureWaiting = false;
    if (captureController !== null) {
      try {
        captureController.close();
      } catch {
        // Controller already closed or errored.
      }
    }
    wakeWire();
    wakeCapture();
  };

  const errorCapture = (error: unknown): void => {
    if (captureState === 'closed') return;
    captureState = 'closed';
    captureWaiting = false;
    if (captureController !== null) {
      try {
        captureController.error(error);
      } catch {
        // Controller already closed or errored.
      }
    }
    wakeWire();
    wakeCapture();
  };

  const captureBody = new ReadableStream<Uint8Array>({
    start(controller) {
      captureController = controller;
    },
    async pull(controller) {
      if (currentCaptureState() === 'detached') {
        let reader: ReadableStreamDefaultReader<Uint8Array>;
        try {
          reader = ensureSourceReader();
        } catch (error) {
          controller.error(error);
          return;
        }
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (error) {
          releaseSourceReader();
          controller.error(error);
          return;
        }
        if (step.done) {
          releaseSourceReader();
          controller.close();
          return;
        }
        controller.enqueue(step.value);
        return;
      }

      if (currentCaptureState() === 'closed') return;

      while (currentWireState() === 'unopened' || currentWireState() === 'open') {
        captureWaiting = true;
        wakeWire();
        await new Promise<void>(resolve => {
          resolveCapturePullWait = resolve;
        });
        if (currentCaptureState() === 'closed') return;
        if (!isCaptureWaiting()) return;
      }

      const priorError = currentSourceError();
      if (priorError !== null) {
        errorCapture(priorError.value);
        return;
      }
      if (sourceDone) {
        closeCapture();
        return;
      }

      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = ensureSourceReader();
      } catch (error) {
        sourceError = { value: error };
        errorCapture(error);
        return;
      }
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        sourceError = { value: error };
        releaseSourceReader();
        errorCapture(error);
        return;
      }
      if (currentCaptureState() === 'closed') return;
      if (step.done) {
        sourceDone = true;
        releaseSourceReader();
        closeCapture();
        return;
      }
      controller.enqueue(step.value);
    },
    async cancel(reason) {
      const wasDetached = currentCaptureState() === 'detached';
      captureState = 'closed';
      captureWaiting = false;
      wakeWire();
      wakeCapture();
      if (wasDetached || currentWireState() === 'detached' || currentWireState() === 'closed') {
        await cancelSourceReader(reason);
      }
    },
  }, { highWaterMark: 0 });

  const wireBody: ReplayableBody = {
    contentLength: source.contentLength,
    open: () => {
      openCount += 1;
      if (currentCaptureState() === 'detached' || openCount > 1) {
        return source.open();
      }
      wireState = 'open';
      return new ReadableStream<Uint8Array>({
        async pull(wireController) {
          if (currentCaptureState() === 'active' && !isCaptureWaiting()) {
            await new Promise<void>(resolve => {
              resolveCaptureReady = resolve;
            });
          }
          if (currentWireState() !== 'open') return;

          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try {
            reader = ensureSourceReader();
          } catch (error) {
            sourceError = { value: error };
            const wasOpen = currentWireState() === 'open';
            wireState = 'closed';
            errorCapture(error);
            if (wasOpen) wireController.error(error);
            return;
          }

          let step: ReadableStreamReadResult<Uint8Array>;
          const readPromise = reader.read();
          pendingSourceRead = readPromise;
          try {
            step = await readPromise;
          } catch (error) {
            if (pendingSourceRead === readPromise) pendingSourceRead = null;
            sourceError = { value: error };
            const wasOpen = currentWireState() === 'open';
            wireState = 'closed';
            releaseSourceReader();
            errorCapture(error);
            if (wasOpen) wireController.error(error);
            return;
          }
          if (pendingSourceRead === readPromise) pendingSourceRead = null;

          if (currentWireState() !== 'open') {
            if (currentCaptureState() === 'active') {
              if (step.done) {
                sourceDone = true;
                releaseSourceReader();
                closeCapture();
              } else {
                captureWaiting = false;
                captureController!.enqueue(step.value);
                wakeCapture();
              }
            } else {
              await cancelSourceReader();
            }
            return;
          }

          if (step.done) {
            sourceDone = true;
            wireState = 'closed';
            releaseSourceReader();
            wireController.close();
            closeCapture();
            return;
          }

          wireController.enqueue(step.value);
          if (currentCaptureState() === 'active') {
            captureWaiting = false;
            captureController!.enqueue(step.value);
            wakeCapture();
          }
        },
        async cancel(reason) {
          if (currentWireState() !== 'open') return;
          wireState = 'detached';
          wakeWire();
          if (currentCaptureState() === 'active') {
            if (pendingSourceRead === null) wakeCapture();
          } else {
            await cancelSourceReader(reason);
          }
        },
      }, { highWaterMark: 0 });
    },
  };

  return {
    wireBody,
    captureBody,
    onCaptureAttached: () => {
      if (!captureBody.locked) {
        captureState = 'detached';
        wakeWire();
      }
    },
    detachUnopenedWire: () => {
      if (wireState !== 'unopened') return;
      wireState = 'detached';
      wakeCapture();
    },
    abortCapture: () => {
      wireState = 'detached';
      closeCapture();
      void cancelSourceReader();
    },
  };
};

export interface SendHttpRequest extends OutboundHttpRequest {
  readonly upstreamId: string;
}

export interface SendHttpOptions {
  readonly fetcher: Fetcher;
  readonly signal: AbortSignal;
  readonly capture?: HttpCapture;
}

export type SendHttpResult =
  | {
    readonly ok: true;
    readonly head: HttpResponseHead;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly recorder: HttpCaptureRecorder | undefined;
    readonly dialStartedAt: number;
  }
  | {
    readonly ok: false;
    readonly error: HttpTransportFailure;
    readonly dialStartedAt?: number;
  };

// Converts caller aborts (checking `signal.aborted` first) and symbol-tagged
// failover transport failures into value-based `HttpTransportFailure` results
// while rethrowing untagged internal/config errors as panics.
export const sendHttp = async (
  req: SendHttpRequest,
  options: SendHttpOptions,
): Promise<SendHttpResult> => {
  if (options.signal.aborted) {
    return { ok: false, error: abortedHttpTransportFailure(options.signal) };
  }

  const serialized = serializeHttpRequestBody(req.body, req.headers);
  let wireBody: FetchInit['body'] = serialized.body;
  let recorder: HttpCaptureRecorder | undefined;
  let bodyTee: ReplayableBodyTee | undefined;
  if (options.capture !== undefined) {
    if (isReplayableBody(serialized.body)) {
      bodyTee = teeReplayableBody(serialized.body);
      wireBody = bodyTee.wireBody;
      recorder = options.capture({
        upstreamId: req.upstreamId,
        url: req.url,
        method: req.method,
        headers: serialized.headers,
        body: bodyTee.captureBody,
      });
      bodyTee.onCaptureAttached();
    } else {
      recorder = options.capture({
        upstreamId: req.upstreamId,
        url: req.url,
        method: req.method,
        headers: serialized.headers,
        body: serialized.body,
      });
    }
  }

  const init: FetchInit = {
    method: req.method,
    headers: headersToWireLines(serialized.headers),
    signal: options.signal,
    ...(wireBody === undefined ? {} : { body: wireBody }),
  };

  const dialStartedAt = performance.now();
  let response: Response;
  try {
    response = await options.fetcher(req.url, init);
  } catch (error) {
    if (options.signal.aborted) {
      bodyTee?.abortCapture();
      recorder?.cancel(options.signal.reason);
      return {
        ok: false,
        error: abortedHttpTransportFailure(options.signal, error),
        dialStartedAt,
      };
    }
    bodyTee?.detachUnopenedWire();
    recorder?.fail(error);
    if (isFailoverTransportError(error)) {
      return { ok: false, error: { kind: 'transport', error }, dialStartedAt };
    }
    throw error;
  }

  bodyTee?.detachUnopenedWire();

  const head: HttpResponseHead = {
    status: response.status,
    headers: headersFromWebHeaders(response.headers),
  };
  recorder?.recordResponse(head);

  return {
    ok: true,
    head,
    body: response.body,
    recorder,
    dialStartedAt,
  };
};
