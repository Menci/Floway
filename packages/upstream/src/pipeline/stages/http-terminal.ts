import type { FetchInit } from '../../fetch.ts';
import {
  abortedTransportError,
  type HttpResponseHead,
  type HttpTransportError,
} from '../http.ts';
import { upstreamBaseSpace } from '../space.ts';
import {
  carryResources,
  createStream,
  err,
  headersFromWebHeaders,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';

export const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

const toTransportError = (error: unknown, signal: AbortSignal): HttpTransportError => {
  if (signal.aborted) return abortedTransportError(signal);
  return {
    kind: 'transport',
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  };
};

export const httpTerminal = upstreamBaseSpace.stage.terminal({
  name: 'upstream:http-terminal',
  request: {
    'http.url': required,
    'http.method': required,
    'http.headers': required,
    'http.body': required,
    upstream: required,
  },
  response: {
    'http.result': required,
  },
  execute: async (facts, scope) => {
    if (scope.signal.aborted) {
      return { 'http.result': err(abortedTransportError(scope.signal)) };
    }

    const bodyBytes = facts['http.body'];
    const bodyInit: BodyInit | undefined = bodyBytes === null
      ? undefined
      : bodyBytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength)
        : bodyBytes.slice();

    const init: FetchInit = {
      method: facts['http.method'],
      headers: headersToWireLines(facts['http.headers']),
      signal: scope.signal,
      ...(bodyInit === undefined ? {} : { body: bodyInit }),
    };

    let response: Response;
    try {
      response = await scope.services.fetcher(facts.upstream, { capture: true })(facts['http.url'], init);
    } catch (error) {
      return { 'http.result': err(toTransportError(error, scope.signal)) };
    }

    const head: HttpResponseHead = {
      status: response.status,
      statusText: response.statusText,
      headers: headersFromWebHeaders(response.headers),
    };

    if (response.body === null) {
      return { 'http.result': ok({ head, body: null }) };
    }

    const readable = response.body;
    const body = createStream<Result<Uint8Array, HttpTransportError>>(scope, producer => (async function* () {
      if (producer.signal.aborted) {
        void readable.cancel(producer.signal.reason).catch(() => {});
        yield err(abortedTransportError(producer.signal));
        return;
      }

      const reader = readable.getReader();
      let cancelledByAbort = false;
      let reachedEof = false;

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
            yield err(toTransportError(error, producer.signal));
            return;
          }
          if (step.done) {
            // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
            // reads with `{ done: true }`, so track abort-initiated cancel to
            // avoid misclassifying cancellation as natural EOF.
            if (cancelledByAbort) {
              yield err(abortedTransportError(producer.signal));
              return;
            }
            reachedEof = true;
            return;
          }
          yield ok(step.value);
        }
      } finally {
        producer.signal.removeEventListener('abort', onAbort);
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

    return { 'http.result': carryResources(ok({ head, body }), body) };
  },
});
