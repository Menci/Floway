import { sendHttp } from '../../http/send.ts';
import {
  abortedHttpTransportFailure,
  outboundHttpRawResponse,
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
  ok,
  optional,
  required,
  type Result,
  type Tail,
} from '@floway-dev/pipeline';

export interface SendHttpStageOptions {
  readonly name?: string;
}

export const createSendHttpStage = (
  options?: SendHttpStageOptions,
): Tail<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =>
  upstreamBaseSpace.stage.terminal({
    name: options?.name ?? 'upstream:send-http',
    request: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
      upstream: required,
    },
    response: {
      'outbound.http.raw': required,
      'outbound.http.dialStartedAt': optional,
    },
    execute: async (req, scope) => {
      const sent = await sendHttp({
        upstream: req.upstream,
        url: req['outbound.http.url'],
        method: req['outbound.http.method'],
        headers: req['outbound.http.headers'],
        body: req['outbound.http.body'],
      }, scope);

      if (!sent.ok) {
        return {
          'outbound.http.raw': err(sent.error),
          ...(sent.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': sent.dialStartedAt }),
        };
      }

      if (sent.body === null) {
        sent.recorder?.finish();
        return {
          'outbound.http.raw': ok(outboundHttpRawResponse(sent.head, null)),
          'outbound.http.dialStartedAt': sent.dialStartedAt,
        };
      }

      const readable = sent.body;
      const recorder = sent.recorder;
      const body = createStream<Result<Uint8Array, HttpTransportFailure>>(scope, producer => {
        // Register disposeSignal eagerly inside setup so unopened O(1)
        // disposal immediately cancels the socket and terminates capture.
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let started = false;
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
          } else if (!started) {
            cancelState.promise ??= readable.cancel().catch(() => {});
          }
        };
        producer.disposeSignal.addEventListener('abort', onDispose, { once: true });

        return (async function* (): AsyncGenerator<Result<Uint8Array, HttpTransportFailure>, void, void> {
          if (cancelledByDispose || producer.disposeSignal.aborted) {
            terminateRecorderCancel();
            producer.disposeSignal.removeEventListener('abort', onDispose);
            return;
          }
          if (producer.signal.aborted) {
            cancelledByAbort = true;
            terminateRecorderCancel(producer.signal.reason);
            producer.disposeSignal.removeEventListener('abort', onDispose);
            void readable.cancel(producer.signal.reason).catch(() => {});
            yield err(abortedHttpTransportFailure(producer.signal));
            return;
          }

          started = true;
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
                // reads with `{ done: true }`, so track abort-initiated cancel to
                // avoid misclassifying cancellation as natural EOF.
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
        })();
      });

      return {
        'outbound.http.raw': ok(outboundHttpRawResponse(sent.head, body)),
        'outbound.http.dialStartedAt': sent.dialStartedAt,
      };
    },
  });
