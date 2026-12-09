import { parseBufferedHttpBody, readResponseBytes } from '../../http/body.ts';
import {
  abortedHttpTransportFailure,
  sseHttpBody,
  type HttpTransportFailure,
} from '../../http/types.ts';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import { HttpTransportError, isAbortError } from '@floway-dev/http';
import {
  createStream,
  err,
  getHeader,
  ok,
  optional,
  required,
  type Result,
  type Step,
} from '@floway-dev/pipeline';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';

export interface ReadHttpResponseStageOptions {
  readonly name?: string;
}

export const createReadHttpResponseStage = (
  options?: ReadHttpResponseStageOptions,
): Step<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =>
  upstreamBaseSpace.stage.step({
    name: options?.name ?? 'upstream:read-http-response',
    response: {
      needs: {
        'outbound.http.raw': required,
      },
      consumes: ['outbound.http.raw'],
      provides: {
        'outbound.http.head': required,
        'outbound.http.body': optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.raw': raw, ...rest } = res;

      if (!raw.ok) {
        return {
          ...rest,
          'outbound.http.head': err(raw.error),
        };
      }

      const { head } = raw.value;
      const { body, recorder } = scope.open(raw.value.body);
      const contentType = getHeader(head.headers, 'content-type') ?? null;
      const is2xx = head.status >= 200 && head.status < 300;
      const isEventStream = is2xx && isEventStreamMediaType(contentType ?? '');

      if (isEventStream) {
        if (body === null) {
          recorder?.finish();
          return {
            ...rest,
            'outbound.http.head': ok(head),
            'outbound.http.body': ok({ kind: 'none' }),
          };
        }

        const readable = body;
        const stream = createStream<Result<SseReadableFrame, HttpTransportFailure>>(scope, producer => {
          // Register disposeSignal eagerly inside setup so unopened O(1)
          // disposal immediately cancels the socket and terminates capture.
          let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
          let byteChunksStarted = false;
          let cancelledByDispose = false;
          let cancelledByAbort = false;
          let reachedEof = false;
          let recorderTerminated = false;
          const cancelState: { promise: Promise<void> | null } = { promise: null };

          const terminateRecorderCancel = (reason?: unknown): void => {
            if (recorderTerminated) return;
            recorderTerminated = true;
            recorder?.cancel(reason);
          };

          const onDispose = (): void => {
            cancelledByDispose = true;
            terminateRecorderCancel();
            if (reachedEof) return;
            if (reader !== null) {
              cancelState.promise ??= reader.cancel().catch(() => {});
            } else if (!byteChunksStarted) {
              cancelState.promise ??= readable.cancel().catch(() => {});
            }
          };
          producer.disposeSignal.addEventListener('abort', onDispose, { once: true });

          const byteChunks = async function* (): AsyncGenerator<Result<Uint8Array, HttpTransportFailure>, void, void> {
            if (cancelledByDispose || producer.disposeSignal.aborted) {
              terminateRecorderCancel();
              return;
            }
            if (producer.signal.aborted) {
              cancelledByAbort = true;
              terminateRecorderCancel(producer.signal.reason);
              void readable.cancel(producer.signal.reason).catch(() => {});
              yield err(abortedHttpTransportFailure(producer.signal));
              return;
            }

            byteChunksStarted = true;
            reader = readable.getReader();

            const onAbort = (): void => {
              cancelledByAbort = true;
              cancelState.promise ??= reader?.cancel(producer.signal.reason).catch(() => {}) ?? null;
            };
            producer.signal.addEventListener('abort', onAbort, { once: true });

            try {
              while (true) {
                let step: ReadableStreamReadResult<Uint8Array>;
                try {
                  step = await reader.read();
                } catch (error) {
                  if (cancelledByDispose || producer.disposeSignal.aborted) {
                    terminateRecorderCancel();
                    return;
                  }
                  if (cancelledByAbort || producer.signal.aborted || isAbortError(error)) {
                    cancelledByAbort = true;
                    terminateRecorderCancel(producer.signal.aborted ? producer.signal.reason : error);
                    yield err(abortedHttpTransportFailure(producer.signal, error));
                    return;
                  }
                  recorderTerminated = true;
                  recorder?.fail(error);
                  yield err({
                    kind: 'transport',
                    error: error instanceof Error ? error : new HttpTransportError(error),
                  });
                  return;
                }

                if (step.done) {
                  // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
                  // reads with `{ done: true }`, so distinguish dispose, abort, and EOF.
                  if (cancelledByDispose || producer.disposeSignal.aborted) {
                    terminateRecorderCancel();
                    return;
                  }
                  if (cancelledByAbort || producer.signal.aborted) {
                    terminateRecorderCancel(producer.signal.reason);
                    yield err(abortedHttpTransportFailure(producer.signal));
                    return;
                  }
                  reachedEof = true;
                  recorderTerminated = true;
                  recorder?.finish();
                  return;
                }

                recorder?.recordChunk(step.value);
                yield ok(step.value);
              }
            } finally {
              producer.signal.removeEventListener('abort', onAbort);
              producer.disposeSignal.removeEventListener('abort', onDispose);
              if (!recorderTerminated) {
                terminateRecorderCancel(cancelledByAbort ? producer.signal.reason : undefined);
              }
              if (cancelState.promise !== null) {
                await cancelState.promise;
              } else if (!reachedEof && !cancelledByAbort && !cancelledByDispose) {
                try {
                  await reader.cancel();
                } catch {
                  // Underlying stream already closed or errored.
                }
              }
              try {
                reader.releaseLock();
              } catch {
                // Lock already released.
              }
              reader = null;
            }
          };

          return (async function* () {
            try {
              for await (const frame of decodeSSEFrames(byteChunks())) {
                if (cancelledByDispose || producer.disposeSignal.aborted) return;
                yield frame;
                if (!frame.ok) return;
              }
            } finally {
              producer.disposeSignal.removeEventListener('abort', onDispose);
              if (!byteChunksStarted && !reachedEof) {
                terminateRecorderCancel();
                if (cancelState.promise !== null) {
                  await cancelState.promise;
                } else {
                  try {
                    await readable.cancel();
                  } catch {
                    // Underlying stream already closed or errored.
                  }
                }
              }
            }
          })();
        });

        return {
          ...rest,
          'outbound.http.head': ok(head),
          'outbound.http.body': ok(sseHttpBody(stream)),
        };
      }

      const read = await readResponseBytes(body, scope.signal, recorder);
      if (!read.ok) {
        return {
          ...rest,
          'outbound.http.head': ok(head),
          'outbound.http.body': err(read.error),
        };
      }

      return {
        ...rest,
        'outbound.http.head': ok(head),
        'outbound.http.body': ok(parseBufferedHttpBody(read.value, contentType)),
      };
    },
  });
