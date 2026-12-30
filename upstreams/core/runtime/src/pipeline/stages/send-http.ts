import { sendHttp } from '../../http/send.ts';
import {
  abortedHttpTransportFailure,
  type HttpTransportFailure,
} from '../../http/types.ts';
import type { OutboundHttpResponse } from '../http.ts';
import type { UpstreamServices } from '../space.ts';
import { HttpTransportError } from '@floway-dev/http';
import {
  carryResources,
  createStream,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { UpstreamSnapshot } from '@floway-dev/upstream-shared';

// Outbound HTTP transport terminal operating strictly on HTTP wire primitives.
// Exposes the raw body as `Stream<Uint8Array, HttpTransportFailure> | null`
// and cancels the underlying WHATWG reader via `producer.signal` when the
// owning call is aborted.
export const sendHttpStage = defineTerminal({
  name: 'upstream:send-http',
  services: service<UpstreamServices>(),
  request: {
    'outbound.http.url': required<string>(),
    'outbound.http.method': required<string>(),
    'outbound.http.headers': required<HttpHeaders>(),
    'outbound.http.body': required<HttpRequestBody>(),
    upstream: required<UpstreamSnapshot>(),
  },
  response: {
    'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
    'outbound.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return { 'outbound.http.response': err(abortedHttpTransportFailure(scope.signal)) };
    }
    const attemptRetention = scope.services.attemptRetention;
    attemptRetention?.arm();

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
      ...(scope.services.fileStore === undefined ? {} : { fileStore: scope.services.fileStore }),
    });

    if (!sent.ok) {
      attemptRetention?.disarm();
      return {
        'outbound.http.response': err(sent.error),
        ...(sent.dialStartedAt === undefined ? {} : { 'outbound.dialStartedAt': sent.dialStartedAt }),
      };
    }

    const is2xx = sent.head.status >= 200 && sent.head.status < 300;
    if (sent.body === null) {
      sent.recorder?.finish();
      if (!is2xx) {
        attemptRetention?.disarm();
      }
      return {
        'outbound.http.response': ok({ head: sent.head, body: null }),
        'outbound.dialStartedAt': sent.dialStartedAt,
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
            if (cancelledByAbort || producer.signal.aborted) {
              cancelledByAbort = true;
              terminateRecorderCancel(producer.signal.reason);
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
        if (!is2xx) {
          attemptRetention?.disarm();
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
    })(), {
      onDisposeUnopened: () => {
        const reason = scope.signal.aborted ? scope.signal.reason : undefined;
        if (!is2xx) {
          attemptRetention?.disarm();
        }
        recorder?.cancel(reason);
        return readable.cancel(reason).catch(() => {});
      },
    });

    return {
      'outbound.http.response': carryResources(ok({ head: sent.head, body }), body),
      'outbound.dialStartedAt': sent.dialStartedAt,
    };
  },
});
