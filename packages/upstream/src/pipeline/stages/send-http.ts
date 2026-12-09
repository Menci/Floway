import { sendHttp } from '../../http/send.ts';
import {
  abortedHttpTransportFailure,
  type HttpTransportFailure,
} from '../../http/types.ts';
import { outboundHttpRawResponse } from '../http.ts';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import { HttpTransportError, isAbortError } from '@floway-dev/http';
import {
  carryResources,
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

// Pure outbound HTTP transport terminal: knows only HTTP request/response wire
// primitives, never AI protocols, op policies, models, or usage. Exposes the
// raw body as `Stream<Uint8Array, HttpTransportFailure> | null` (never an
// ad-hoc `Resource`) and cancels the underlying WHATWG reader exclusively via
// `producer.signal` when the owning call is aborted.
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
        upstreamId: req.upstream.id,
        url: req['outbound.http.url'],
        method: req['outbound.http.method'],
        headers: req['outbound.http.headers'],
        body: req['outbound.http.body'],
      }, {
        fetcher: scope.services.http.fetcher(req.upstream),
        signal: scope.signal,
        ...(scope.services.http.capture === undefined ? {} : { capture: scope.services.http.capture }),
      });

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
      const body = createStream<Result<Uint8Array, HttpTransportFailure>>(scope, producer => (async function* () {
        let recorderTerminated = false;
        const terminateRecorderCancel = (reason?: unknown): void => {
          if (recorderTerminated) return;
          recorderTerminated = true;
          recorder?.cancel(reason);
        };

        if (producer.signal.aborted) {
          terminateRecorderCancel(producer.signal.reason);
          void readable.cancel(producer.signal.reason).catch(() => {});
          yield err(abortedHttpTransportFailure(producer.signal));
          return;
        }

        const reader = readable.getReader();
        let cancelledByAbort = false;
        let reachedEof = false;
        const cancelState: { promise: Promise<void> | null } = { promise: null };

        const onAbort = (): void => {
          cancelledByAbort = true;
          cancelState.promise ??= reader.cancel(producer.signal.reason).catch(() => {});
        };
        producer.signal.addEventListener('abort', onAbort, { once: true });

        try {
          while (true) {
            let step: ReadableStreamReadResult<Uint8Array>;
            try {
              step = await reader.read();
            } catch (error) {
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
          if (!recorderTerminated) {
            terminateRecorderCancel(cancelledByAbort ? producer.signal.reason : undefined);
          }
          if (cancelState.promise !== null) {
            await cancelState.promise;
          } else if (!reachedEof && !cancelledByAbort) {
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
        }
      })());

      return {
        'outbound.http.raw': carryResources(ok(outboundHttpRawResponse(sent.head, body)), body),
        'outbound.http.dialStartedAt': sent.dialStartedAt,
      };
    },
  });
