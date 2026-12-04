import {
  upstreamBaseFacts,
  type HttpResponseFact,
  type HttpTransportError,
  type UpstreamStreamError,
} from './facts.ts';
import type { FetchInit } from '../options.ts';
import {
  err,
  ok,
  required,
  type HeaderValue,
  type HostScope,
  type HttpHeaders,
  type ManagedStream,
  type Result,
  type StreamCursor,
} from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';

export const DEFAULT_MAX_UPSTREAM_BODY_BYTES = 64 * 1024 * 1024;

export type UpstreamBodyReadError =
  | HttpTransportError
  | { readonly kind: 'overflow'; readonly maxBytes: number };

export type UpstreamStreamDecoder<TEvent> = (
  bytes: AsyncIterable<Result<Uint8Array, HttpTransportError>>,
  signal: AbortSignal,
) => AsyncIterable<Result<TEvent, UpstreamStreamError>>;

export interface StreamWrapperScope {
  readonly wrapStream: <TIn, EIn, Item extends Result<any, any> = never>(
    source: ManagedStream<TIn, EIn>,
    factory: (cursor: StreamCursor<TIn, EIn>, scope: HostScope) => AsyncIterable<Item>,
  ) => ManagedStream<
    Item extends { readonly ok: true; readonly value: infer T } ? T : never,
    Item extends { readonly ok: false; readonly error: infer E } ? E : never
  >;
}

export const headersToWireLines = (
  headers: readonly (readonly [string, HeaderValue])[],
): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

export const headersFromWebHeaders = (headers: Headers): HttpHeaders => {
  const entries: HttpHeaders = [];
  const hasGetSetCookie = typeof headers.getSetCookie === 'function';
  for (const [name, value] of headers) {
    if (hasGetSetCookie && name.toLowerCase() === 'set-cookie') continue;
    entries.push([name, value]);
  }
  if (hasGetSetCookie) {
    for (const cookie of headers.getSetCookie()) {
      entries.push(['set-cookie', cookie]);
    }
  }
  return entries;
};

const abortedTransportError = (signal: AbortSignal): HttpTransportError =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

const toTransportError = (error: unknown, signal: AbortSignal): HttpTransportError => {
  if (signal.aborted) return abortedTransportError(signal);
  return {
    kind: 'transport',
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  };
};

export const httpTerminal = upstreamBaseFacts.defineStage({
  name: 'upstream:http-terminal',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
      upstream: required,
    },
  },
  return: {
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

    const head: HttpResponseFact = {
      status: response.status,
      statusText: response.statusText,
      headers: headersFromWebHeaders(response.headers),
    };

    if (response.body === null) {
      return { 'http.result': ok({ head, body: null }) };
    }

    const readable = response.body;
    const body = scope.createStream<Result<Uint8Array, HttpTransportError>>(producer => (async function* () {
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

    return { 'http.result': ok({ head, body }) };
  },
});

export const readUpstreamBody = async (
  scope: Pick<HostScope, 'read' | 'signal'>,
  bodyStream: ManagedStream<Uint8Array, HttpTransportError> | null,
  maxBytes: number = DEFAULT_MAX_UPSTREAM_BODY_BYTES,
): Promise<Result<Uint8Array | null, UpstreamBodyReadError>> => {
  if (bodyStream === null) return ok(null);

  const cursor = scope.read(bodyStream);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for await (const item of cursor) {
    if (!item.ok) {
      cursor.discard();
      return err(
        scope.signal.aborted
          ? abortedTransportError(scope.signal)
          : item.error,
      );
    }
    const chunk = item.value;
    if (chunk.byteLength === 0) continue;
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      cursor.discard();
      return err({ kind: 'overflow', maxBytes });
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return ok(new Uint8Array(0));
  if (chunks.length === 1) return ok(chunks[0]!);

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(out);
};

export const parseStream = <TEvent>(
  scope: StreamWrapperScope,
  bodyStream: ManagedStream<Uint8Array, HttpTransportError>,
  decoder: UpstreamStreamDecoder<TEvent>,
): ManagedStream<TEvent, UpstreamStreamError> =>
  scope.wrapStream(bodyStream, (cursor, producer) => (async function* () {
    try {
      for await (const item of decoder(cursor, producer.signal)) {
        yield item;
        if (!item.ok) return;
      }
    } finally {
      cursor.discard();
    }
  })());
