import type { HttpStreamError, HttpTransportResult } from './facts.ts';
import { headersFromWeb, unwrapHeaders } from './headers.ts';
import type { HttpHeaders } from './headers.ts';
import type { Fetcher } from './types.ts';
import type { ProducerScope, Result } from '@floway-dev/pipeline';

const formatUnknownError = (cause: unknown): string => {
  if (typeof cause === 'string') return cause;
  try {
    if (cause instanceof Error) return cause.message || cause.name || 'Error';
    return String(cause);
  } catch {
    try {
      return Object.prototype.toString.call(cause);
    } catch {
      return 'Unknown transport error';
    }
  }
};

const toTransportError = (cause: unknown): HttpStreamError => ({
  kind: 'transport',
  cause,
  message: formatUnknownError(cause),
});

const toBodyInit = (body: Uint8Array | null): BodyInit | null => {
  if (body === null) return null;
  return body.buffer instanceof ArrayBuffer
    ? (body as Uint8Array<ArrayBuffer>)
    : new Uint8Array(body);
};

const createBodyStream = (
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Result<Uint8Array, HttpStreamError>, void, unknown> => {
  const reader = body.getReader();
  let readerCancelPromise: Promise<void> | undefined;
  let reachedEof = false;
  let readErrored = false;

  const cancelReader = (reason: unknown): Promise<void> => {
    readerCancelPromise ??= reader.cancel(reason).catch(() => undefined);
    return readerCancelPromise;
  };

  const onAbort = (): void => {
    void cancelReader(signal.reason);
  };

  if (signal.aborted) {
    void cancelReader(signal.reason);
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return (async function* () {
    try {
      for (;;) {
        if (signal.aborted) {
          await cancelReader(signal.reason);
          yield { ok: false, error: toTransportError(signal.reason) };
          return;
        }

        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          readErrored = true;
          yield { ok: false, error: toTransportError(error) };
          return;
        }

        if (signal.aborted) {
          await cancelReader(signal.reason);
          yield { ok: false, error: toTransportError(signal.reason) };
          return;
        }

        if (chunk.done) {
          reachedEof = true;
          return;
        }

        if (chunk.value.byteLength > 0) {
          yield { ok: true, value: chunk.value };
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (readerCancelPromise) {
        await readerCancelPromise;
      } else if (!reachedEof && !readErrored) {
        await cancelReader(signal.aborted ? signal.reason : undefined);
      }
      reader.releaseLock();
    }
  })();
};

export const sendHttpRequest = async (
  request: {
    readonly url: string;
    readonly method: string;
    readonly headers: HttpHeaders;
    readonly body: Uint8Array | null;
  },
  scope: Pick<ProducerScope<object>, 'signal' | 'createStream'>,
  fetcher: Fetcher,
): Promise<HttpTransportResult> => {
  if (scope.signal.aborted) {
    return { ok: false, error: toTransportError(scope.signal.reason) };
  }

  const headers = unwrapHeaders(request.headers);
  const body = toBodyInit(request.body);
  const startedAt = performance.now();

  let response: Response;
  try {
    response = await fetcher(request.url, {
      method: request.method,
      headers,
      body,
      signal: scope.signal,
    });
  } catch (error) {
    return { ok: false, error: toTransportError(error) };
  }

  const stream = response.body;
  const responseBody = stream === null
    ? null
    : scope.createStream<Uint8Array, HttpStreamError>(producer => createBodyStream(stream, producer.signal));

  return {
    ok: true,
    value: {
      status: response.status,
      headers: headersFromWeb(response.headers),
      body: responseBody,
      startedAt,
    },
  };
};
