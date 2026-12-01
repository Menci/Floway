import { bindHttpAbort, isCausedBy } from './abort.ts';
import { HttpResponseError, HttpTransportError } from './errors.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from './facts.ts';
import { responseHeaderEntries } from './headers.ts';
import type { Fetcher, FetchResponse } from './types.ts';
import type { Result } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';

export interface SerializedHttpRequest {
  url: string;
  method: string;
  headers: HttpHeaders;
  body: Uint8Array | null;
}

type HttpByteStream = AsyncGenerator<Result<Uint8Array, HttpStreamError>, void, unknown>;

export type HttpResponseSource = Omit<HttpResponseFact, 'body'> & { body: HttpByteStream | null };

const httpFailure = (
  cause: unknown,
  signal: AbortSignal,
  classifyBodyFailure?: FetchResponse['classifyBodyFailure'],
): HttpStreamError => {
  if (isCausedBy(cause, signal.reason)) return { kind: 'abort', cause };
  if (cause instanceof HttpTransportError || cause instanceof HttpResponseError) {
    return { kind: 'transport', cause };
  }
  const classified = classifyBodyFailure?.(cause);
  if (classified !== undefined) return classified;
  throw cause;
};

const readBody = (
  body: ReadableStream<Uint8Array>,
  classifyBodyFailure: FetchResponse['classifyBodyFailure'],
  { signal, release }: ReturnType<typeof bindHttpAbort>,
): HttpByteStream => {
  let started = false;
  let abandoned = false;
  let released = false;
  let preStartClose: Promise<IteratorResult<Result<Uint8Array, HttpStreamError>, void>> | undefined;
  const releaseBinding = (): void => {
    if (released) return;
    released = true;
    release();
  };
  const cancel = async (target: Pick<ReadableStream<Uint8Array>, 'cancel'>): Promise<void> => {
    try {
      await target.cancel();
    } catch (cause) {
      if (!abandoned) throw cause;
      // An errored stream rejects cancellation with its stored failure. The
      // caller has relinquished expected results on this remainder.
      httpFailure(cause, signal, classifyBodyFailure);
    }
  };
  const stream = (async function* (): HttpByteStream {
    started = true;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let terminal = false;
    let failure: HttpStreamError;
    try {
      reader = body.getReader();
      while (true) {
        let item: ReadableStreamReadResult<Uint8Array>;
        try {
          item = await reader.read();
        } catch (cause) {
          terminal = true;
          failure = httpFailure(cause, signal, classifyBodyFailure);
          break;
        }
        if (item.done) {
          terminal = true;
          return;
        }
        yield { ok: true, value: item.value };
      }
    } finally {
      releaseBinding();
      try {
        if (reader !== undefined && !terminal) await cancel(reader);
      } finally {
        reader?.releaseLock();
      }
    }
    yield { ok: false, error: failure };
  })();

  // Native generator return/throw skip the finally block before the first next.
  // The HTTP source already owns the response stream and abort binding at that point.
  const end = stream.return.bind(stream);
  const fail = stream.throw.bind(stream);
  stream.return = value => {
    abandoned = true;
    if (started) return preStartClose === undefined ? end(value) : preStartClose.then(() => end(value));
    started = true;
    releaseBinding();
    const closed = end(value);
    const pending = cancel(body).then(() => closed);
    preStartClose = pending.then(() => closed, () => closed);
    return pending;
  };
  stream.throw = err => {
    abandoned = true;
    if (started) return fail(err);
    started = true;
    releaseBinding();
    return cancel(body).catch(() => {}).then(() => fail(err));
  };
  return stream;
};

export const sendHttpRequest = async (
  fetcher: Fetcher,
  request: SerializedHttpRequest,
  signal: AbortSignal,
): Promise<Result<HttpResponseSource, HttpStreamError>> => {
  if (signal.aborted) return { ok: false, error: { kind: 'abort', cause: signal.reason } };
  const { url, method, body } = request;
  const headers: [string, string][] = request.headers.map(([name, value]) => [name, typeof value === 'string' ? value : revealSecret(value)]);
  const wireBody = body === null
    ? null
    : body.buffer instanceof ArrayBuffer ? body as Uint8Array<ArrayBuffer> : new Uint8Array(body);
  const binding = bindHttpAbort(signal);
  let transferred = false;
  let unownedBody: ReadableStream<Uint8Array> | null = null;
  try {
    let response: FetchResponse;
    const startedAt = performance.now();
    try {
      response = await fetcher(url, { method, headers, body: wireBody, signal: binding.signal });
    } catch (cause) {
      return { ok: false, error: httpFailure(cause, binding.signal) };
    }
    const { status, statusText, body: readable, classifyBodyFailure } = response;
    unownedBody = readable;
    const responseHeaders = responseHeaderEntries(response);
    const source = readable === null ? null : readBody(readable, classifyBodyFailure, binding);
    transferred = source !== null;
    if (transferred) unownedBody = null;
    return { ok: true, value: { status, statusText, headers: responseHeaders, body: source, startedAt } };
  } finally {
    if (!transferred) {
      binding.release();
      if (unownedBody !== null) void unownedBody.cancel().catch(() => {});
    }
  }
};
