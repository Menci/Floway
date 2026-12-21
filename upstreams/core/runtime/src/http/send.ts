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
  findHttpBodySourceError,
  isFailoverTransportError,
  isReplayableBody,
  type Fetcher,
  type FetchInit,
  type ReplayableBody,
} from '@floway-dev/http';
import type { LazyTextBlobStore } from '@floway-dev/json-shared';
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
  readonly detachUnpulledWire: () => void;
  readonly detachWire: () => void;
  readonly isWireOpen: () => boolean;
  readonly abortCapture: () => void;
  readonly failCapture: (error: unknown) => void;
}

// Lockstep tee over a `ReplayableBody` so outbound sends preserve streaming
// wire upload with exact `contentLength` while feeding `HttpCapture` without
// materializing the request body into memory or unbounded `tee()` queues.
//
// - When the capture callback locks `captureBody` synchronously, the first
//   `wireBody.open()` drives `source` one chunk at a time in lockstep with
//   `captureBody`.
// - When the capture callback leaves `captureBody` unlocked (e.g. metadata-only
//   spies), wire streams directly from `source` with zero coordination overhead
//   and `captureBody` falls back to a lazy stream from `source.open()`.
// - If the wire stream cancels mid-upload (e.g. proxy fallback) or never pulls
//   a byte before the send settles, `captureBody` drains the remaining bytes
//   from `source`, late readers on an unpulled wire stream fall back to a fresh
//   `source.open()`, and any subsequent `wireBody.open()` streams fresh bytes.
type WireState = 'unopened' | 'open' | 'closed' | 'detached';
type CaptureState = 'active' | 'detached' | 'closed';

const teeReplayableBody = (source: ReplayableBody): ReplayableBodyTee => {
  let wireState: WireState = 'unopened';
  let wirePulled = false;
  let captureState: CaptureState = 'active';
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let pendingSourceRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let captureController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let captureWaiting = false;
  let resolveCaptureReady: (() => void) | null = null;
  let resolveCapturePullWait: (() => void) | null = null;

  // Helpers read closure-mutated state after `await` boundaries without stale narrowing.
  const currentWireState = (): WireState => wireState;
  const currentCaptureState = (): CaptureState => captureState;
  const isCaptureWaiting = (): boolean => captureWaiting;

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
    reader.releaseLock();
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
      reader.releaseLock();
    }
  };

  const closeCapture = (): void => {
    if (captureState === 'closed') return;
    captureState = 'closed';
    captureWaiting = false;
    captureController?.close();
    wakeWire();
    wakeCapture();
  };

  const errorCapture = (error: unknown): void => {
    if (captureState === 'closed') return;
    captureState = 'closed';
    captureWaiting = false;
    captureController?.error(error);
    wakeWire();
    wakeCapture();
  };

  const captureBody = new ReadableStream<Uint8Array>({
    start(controller) {
      captureController = controller;
    },
    async pull(controller) {
      if (currentCaptureState() === 'closed') return;

      if (currentCaptureState() === 'active') {
        while (currentWireState() === 'unopened' || currentWireState() === 'open') {
          captureWaiting = true;
          wakeWire();
          await new Promise<void>(resolve => {
            resolveCapturePullWait = resolve;
          });
          if (currentCaptureState() === 'closed') return;
          if (!isCaptureWaiting()) return;
        }
      }

      let reader: ReadableStreamDefaultReader<Uint8Array>;
      try {
        reader = ensureSourceReader();
      } catch (error) {
        errorCapture(error);
        return;
      }
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        releaseSourceReader();
        errorCapture(error);
        return;
      }
      if (currentCaptureState() === 'closed') return;
      if (step.done) {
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
      if (currentCaptureState() !== 'active' || wireState !== 'unopened') {
        return source.open();
      }
      wireState = 'open';
      let fallbackReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      const pullFallback = async (wireController: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
        let reader: ReadableStreamDefaultReader<Uint8Array>;
        try {
          fallbackReader ??= source.open().getReader();
          reader = fallbackReader;
        } catch (error) {
          wireController.error(error);
          return;
        }
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (error) {
          fallbackReader = null;
          reader.releaseLock();
          wireController.error(error);
          return;
        }
        if (step.done) {
          fallbackReader = null;
          reader.releaseLock();
          wireController.close();
          return;
        }
        wireController.enqueue(step.value);
      };

      return new ReadableStream<Uint8Array>({
        async pull(wireController) {
          if (fallbackReader === null && currentWireState() === 'open' && currentCaptureState() === 'active' && !isCaptureWaiting()) {
            await new Promise<void>(resolve => {
              resolveCaptureReady = resolve;
            });
          }
          if (fallbackReader !== null || (currentWireState() !== 'open' && !wirePulled)) {
            await pullFallback(wireController);
            return;
          }
          if (currentWireState() !== 'open') return;
          wirePulled = true;

          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try {
            reader = ensureSourceReader();
          } catch (error) {
            wireState = 'closed';
            errorCapture(error);
            wireController.error(error);
            return;
          }

          let step: ReadableStreamReadResult<Uint8Array>;
          const readPromise = reader.read();
          pendingSourceRead = readPromise;
          try {
            step = await readPromise;
          } catch (error) {
            if (pendingSourceRead === readPromise) pendingSourceRead = null;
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
          if (fallbackReader !== null) {
            const reader = fallbackReader;
            fallbackReader = null;
            try {
              await reader.cancel(reason);
            } catch {
              // Underlying source already closed or errored.
            } finally {
              reader.releaseLock();
            }
            return;
          }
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
    detachUnpulledWire: () => {
      if (wireState !== 'unopened' && !(wireState === 'open' && !wirePulled)) return;
      wireState = 'detached';
      wakeWire();
      wakeCapture();
    },
    detachWire: () => {
      if (wireState !== 'unopened' && wireState !== 'open') return;
      wireState = 'detached';
      wakeWire();
      if (currentCaptureState() === 'active') {
        if (pendingSourceRead === null) wakeCapture();
      } else {
        void cancelSourceReader();
      }
    },
    isWireOpen: () => wireState === 'open',
    abortCapture: () => {
      wireState = 'detached';
      closeCapture();
      void cancelSourceReader();
    },
    failCapture: error => {
      wireState = 'detached';
      errorCapture(error);
      void cancelSourceReader(error);
    },
  };
};

type CapturableRequestBody = Uint8Array | ReadableStream<Uint8Array> | ReplayableBody | undefined;

export interface CapturedRequestBody<TBody extends CapturableRequestBody> {
  readonly wireBody: TBody;
  readonly recorder: HttpCaptureRecorder | undefined;
  readonly abort: (reason: unknown) => void;
  readonly failBodySource: (error: unknown) => void;
  readonly fail: (error: unknown) => void;
  readonly completeWithoutUpload: (responseHead: HttpResponseHead, responseBody?: Uint8Array) => void;
  readonly onResponseStarted: (head: HttpResponseHead) => HttpCaptureRecorder | undefined;
}

export const beginCapturedRequestBody = <TBody extends CapturableRequestBody>(
  capture: HttpCapture | undefined,
  init: {
    readonly upstreamId: string;
    readonly url: string;
    readonly method: string;
    readonly headers: HttpHeaders;
    readonly body: TBody;
  },
): CapturedRequestBody<TBody> => {
  let wireBody: TBody = init.body;
  let recorder: HttpCaptureRecorder | undefined;
  let bodyTee: ReplayableBodyTee | undefined;

  if (capture !== undefined) {
    let captureBody: Uint8Array | ReadableStream<Uint8Array> | undefined;
    if (isReplayableBody(init.body)) {
      bodyTee = teeReplayableBody(init.body);
      wireBody = bodyTee.wireBody as TBody;
      captureBody = bodyTee.captureBody;
    } else {
      captureBody = init.body;
    }
    recorder = capture({
      upstreamId: init.upstreamId,
      url: init.url,
      method: init.method,
      headers: init.headers,
      body: captureBody,
    });
    bodyTee?.onCaptureAttached();
  }

  return {
    wireBody,
    recorder,
    abort: reason => {
      bodyTee?.abortCapture();
      recorder?.cancel(reason);
    },
    failBodySource: error => {
      bodyTee?.failCapture(error);
      recorder?.fail(error);
    },
    fail: error => {
      bodyTee?.detachWire();
      recorder?.fail(error);
    },
    completeWithoutUpload: (responseHead, responseBody) => {
      bodyTee?.detachUnpulledWire();
      recorder?.recordResponse(responseHead);
      if (responseBody !== undefined && responseBody.byteLength > 0) {
        recorder?.recordChunk(responseBody);
      }
      recorder?.finish();
    },
    onResponseStarted: head => {
      bodyTee?.detachUnpulledWire();
      recorder?.recordResponse(head);
      let activeTee: ReplayableBodyTee | null = bodyTee?.isWireOpen() ? bodyTee : null;
      if (recorder === undefined || activeTee === null) {
        return recorder;
      }
      return {
        recordResponse: recorder.recordResponse,
        recordChunk: recorder.recordChunk,
        finish: () => {
          activeTee?.detachWire();
          activeTee = null;
          recorder.finish();
        },
        cancel: reason => {
          activeTee?.detachWire();
          activeTee = null;
          recorder.cancel(reason);
        },
        fail: error => {
          activeTee?.detachWire();
          activeTee = null;
          recorder.fail(error);
        },
      };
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
  readonly fileStore?: LazyTextBlobStore;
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
// while rethrowing body-source and non-failover internal/config errors as panics.
export const sendHttp = async (
  req: SendHttpRequest,
  options: SendHttpOptions,
): Promise<SendHttpResult> => {
  if (options.signal.aborted) {
    return { ok: false, error: abortedHttpTransportFailure(options.signal) };
  }

  const serialized = serializeHttpRequestBody(req.body, req.headers, options.fileStore);
  const captured = beginCapturedRequestBody(options.capture, {
    upstreamId: req.upstreamId,
    url: req.url,
    method: req.method,
    headers: serialized.headers,
    body: serialized.body,
  });

  const init: FetchInit = {
    method: req.method,
    headers: headersToWireLines(serialized.headers),
    signal: options.signal,
    ...(captured.wireBody === undefined ? {} : { body: captured.wireBody }),
  };

  const dialStartedAt = performance.now();
  let response: Response;
  try {
    response = await options.fetcher(req.url, init);
  } catch (error) {
    if (options.signal.aborted) {
      captured.abort(options.signal.reason);
      return {
        ok: false,
        error: abortedHttpTransportFailure(options.signal, error),
        dialStartedAt,
      };
    }
    const bodySourceError = findHttpBodySourceError(error);
    if (bodySourceError !== null) {
      captured.failBodySource(bodySourceError);
      throw bodySourceError;
    }
    captured.fail(error);
    if (isFailoverTransportError(error)) {
      return { ok: false, error: { kind: 'transport', error }, dialStartedAt };
    }
    throw error;
  }

  const head: HttpResponseHead = {
    status: response.status,
    headers: headersFromWebHeaders(response.headers),
  };

  return {
    ok: true,
    head,
    body: response.body,
    recorder: captured.onResponseStarted(head),
    dialStartedAt,
  };
};
