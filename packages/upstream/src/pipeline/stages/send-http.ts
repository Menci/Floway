import { serializeHttpRequestBody } from '../../http/body.ts';
import {
  abortedTransportError,
  type HttpResponseHead,
  type HttpTransportError,
  type RawHttpResponse,
} from '../../http/types.ts';
import { upstreamBaseSpace } from '../space.ts';
import type { FetchInit } from '@floway-dev/http';
import {
  carryResources,
  createStream,
  err,
  headersFromWebHeaders,
  ok,
  optional,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

const toTransportError = (error: unknown, signal: AbortSignal): HttpTransportError => {
  if (signal.aborted) return abortedTransportError(signal);
  return {
    kind: 'transport',
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  };
};

export const sendHttpStage = upstreamBaseSpace.stage.terminal({
  name: 'upstream:send-http',
  request: {
    'http.url': required,
    'http.method': required,
    'http.headers': required,
    'http.body': required,
    upstream: required,
  },
  response: {
    'http.raw': required,
    'http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return { 'http.raw': err(abortedTransportError(scope.signal)) };
    }

    const serialized = serializeHttpRequestBody(req['http.body'], req['http.headers']);
    const capture = scope.services.http.capture?.({
      upstreamId: req.upstream.id,
      url: req['http.url'],
      method: req['http.method'],
      headers: serialized.headers,
      body: serialized.body,
    });

    const init: FetchInit = {
      method: req['http.method'],
      headers: headersToWireLines(serialized.headers),
      signal: scope.signal,
      ...(serialized.body === undefined ? {} : { body: serialized.body }),
    };

    const dialStartedAt = performance.now();
    let response: Response;
    try {
      response = await scope.services.http.fetcher(req.upstream)(req['http.url'], init);
    } catch (error) {
      capture?.fail(error);
      return {
        'http.raw': err(toTransportError(error, scope.signal)),
        'http.dialStartedAt': dialStartedAt,
      };
    }

    const head: HttpResponseHead = {
      status: response.status,
      headers: headersFromWebHeaders(response.headers),
    };
    capture?.recordResponse(head);

    if (response.body === null) {
      capture?.finish();
      return {
        'http.raw': ok<RawHttpResponse>({ head, body: null }),
        'http.dialStartedAt': dialStartedAt,
      };
    }

    const readable = response.body;
    const body = createStream<Result<Uint8Array, HttpTransportError>>(scope, producer => (async function* () {
      if (producer.signal.aborted) {
        capture?.cancel(producer.signal.reason);
        void readable.cancel(producer.signal.reason).catch(() => {});
        yield err(abortedTransportError(producer.signal));
        return;
      }

      const reader = readable.getReader();
      let cancelledByAbort = false;
      let reachedEof = false;
      let captureTerminated = false;

      const onAbort = (): void => {
        cancelledByAbort = true;
        void reader.cancel(producer.signal.reason).catch(() => {});
      };
      producer.signal.addEventListener('abort', onAbort, { once: true });

      try {
        while (true) {
          let step: ReadableStreamReadResult<Uint8Array>;
          try {
            step = await reader.read();
          } catch (error) {
            captureTerminated = true;
            capture?.fail(error);
            yield err(toTransportError(error, producer.signal));
            return;
          }
          if (step.done) {
            // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
            // reads with `{ done: true }`, so track abort-initiated cancel to
            // avoid misclassifying cancellation as natural EOF.
            if (cancelledByAbort) {
              captureTerminated = true;
              capture?.cancel(producer.signal.reason);
              yield err(abortedTransportError(producer.signal));
              return;
            }
            reachedEof = true;
            captureTerminated = true;
            capture?.finish();
            return;
          }
          capture?.recordChunk(step.value);
          yield ok(step.value);
        }
      } finally {
        producer.signal.removeEventListener('abort', onAbort);
        if (!captureTerminated) {
          capture?.cancel(cancelledByAbort ? producer.signal.reason : undefined);
        }
        if (!reachedEof && !cancelledByAbort) {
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
      'http.raw': ok(carryResources<RawHttpResponse>({ head, body }, body)),
      'http.dialStartedAt': dialStartedAt,
    };
  },
});
