import type { DumpCapture } from './types.ts';
import { encodeBodyForWire } from './wire.ts';
import { toRequestInit, type Fetcher, type FetchInit } from '@floway-dev/http';
import { safeErrorMessage } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

const errorText = (error: unknown): string => {
  try {
    if (error instanceof Error) return error.stack ?? error.message;
  } catch {
    // Fall through to safe formatting when custom Error getters throw.
  }
  return safeErrorMessage(error);
};

const readHeadersPairs = (headers: HeadersInit | undefined): Array<[string, string]> => {
  if (headers === undefined) return [];
  if (headers instanceof Headers) {
    const out: Array<[string, string]> = [];
    headers.forEach((value, name) => { out.push([name, value]); });
    return out;
  }
  if (Array.isArray(headers)) {
    return headers.map(([name, value]) => [name, value]);
  }
  return Object.entries(headers);
};

const contentTypeFromPairs = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

const toBodyBuffer = (bytes: Uint8Array | null): Uint8Array<ArrayBuffer> | null => {
  if (bytes === null) return null;
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
};

const captureRequestPayload = async (
  url: string,
  init: FetchInit,
): Promise<{
  readonly method: string;
  readonly headers: Array<[string, string]>;
  readonly forwardHeaders: HeadersInit | undefined;
  readonly bytes: Uint8Array;
  readonly forwardBody: Uint8Array<ArrayBuffer> | null;
}> => {
  const method = (init.method ?? 'GET').toUpperCase();
  const body = init.body;

  if (body == null) {
    const headers = readHeadersPairs(init.headers);
    return { method, headers, forwardHeaders: init.headers, bytes: new Uint8Array(0), forwardBody: null };
  }
  if (body instanceof Uint8Array) {
    const headers = readHeadersPairs(init.headers);
    return { method, headers, forwardHeaders: init.headers, bytes: body, forwardBody: toBodyBuffer(body) };
  }
  if (typeof body === 'string') {
    const headers = readHeadersPairs(init.headers);
    const bytes = textEncoder.encode(body);
    return { method, headers, forwardHeaders: init.headers, bytes, forwardBody: toBodyBuffer(bytes) };
  }
  if (body instanceof ArrayBuffer) {
    const headers = readHeadersPairs(init.headers);
    const bytes = new Uint8Array(body);
    return { method, headers, forwardHeaders: init.headers, bytes, forwardBody: bytes };
  }
  if (ArrayBuffer.isView(body)) {
    const headers = readHeadersPairs(init.headers);
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { method, headers, forwardHeaders: init.headers, bytes, forwardBody: toBodyBuffer(bytes) };
  }

  // ReadableStream, FormData, URLSearchParams, or caller-supplied Blob: materialize
  // once through Request so synthesized Content-Type (e.g. multipart boundary) and
  // exact wire bytes are captured and replayed to the inner fetcher.
  const requestInit: RequestInit & { duplex: 'half' } = { ...toRequestInit(init), duplex: 'half' };
  const request = new Request(url, requestInit);
  const bytes = new Uint8Array(await request.arrayBuffer());
  return {
    method: request.method,
    headers: [...request.headers],
    forwardHeaders: request.headers,
    bytes,
    forwardBody: bytes,
  };
};

export class HttpCapture {
  readonly exchanges: DumpCapture['exchanges'] = [];
  private readonly captures: Array<RawResponseCapture | null> = [];

  // Marks an exchange as logically complete once protocol completion is
  // established (e.g. on `[DONE]`, `message_stop`, or `response.completed`
  // while a keep-alive socket stays open), clearing any post-completion tail
  // abort or transport reset so the snapshot stays `complete: true, error: null`.
  // Callers invoke this strictly after verified error-free protocol completion.
  markComplete(exchangeIndex = this.captures.length - 1): void {
    if (exchangeIndex < 0 || exchangeIndex >= this.captures.length) return;
    this.captures[exchangeIndex]?.markComplete();
  }

  wrapFetcher(fetcher: Fetcher, upstreamId: string): Fetcher {
    return async (url, init) => {
      const captured = await captureRequestPayload(url, init);
      const exchange: DumpCapture['exchanges'][number] = {
        upstreamId,
        request: {
          url,
          method: captured.method,
          headers: captured.headers,
          body: encodeBodyForWire(captured.bytes, contentTypeFromPairs(captured.headers)),
        },
        response: null,
        error: null,
      };
      const index = this.exchanges.length;
      this.exchanges.push(exchange);
      this.captures.push(null);
      try {
        const response = await fetcher(url, {
          ...init,
          ...(captured.forwardHeaders === undefined ? {} : { headers: captured.forwardHeaders }),
          body: captured.forwardBody,
        });
        const capture = new RawResponseCapture(response, init.signal ?? undefined);
        this.captures[index] = capture;
        Object.defineProperty(exchange, 'response', { enumerable: true, get: () => capture.snapshot() });
        return capture.wrap();
      } catch (error) {
        exchange.error = errorText(error);
        throw error;
      }
    };
  }
}

class RawResponseCapture {
  private readonly chunks: Uint8Array[] = [];
  private eofComplete = false;
  private logicalComplete = false;
  private cancelled = false;
  private readError: string | null = null;
  private cancelError: string | null = null;

  constructor(
    private readonly response: Response,
    private readonly signal?: AbortSignal,
  ) {}

  markComplete(): void {
    this.logicalComplete = true;
    this.readError = null;
    this.cancelError = null;
  }

  snapshot(): NonNullable<DumpCapture['exchanges'][number]['response']> {
    const bytes = new Uint8Array(this.chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of this.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const complete = this.eofComplete || this.logicalComplete;
    return {
      status: this.response.status,
      headers: [...this.response.headers],
      body: encodeBodyForWire(bytes, this.response.headers.get('content-type') ?? ''),
      complete,
      error: this.logicalComplete ? null : (this.readError ?? (complete ? null : this.cancelError)),
    };
  }

  wrap(): Response {
    if (this.response.body === null) {
      this.eofComplete = true;
      return this.response;
    }
    const reader = this.response.body.getReader();
    let released = false;
    const finish = () => {
      if (!released) { released = true; reader.releaseLock(); }
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async controller => {
        try {
          const { value, done } = await reader.read();
          if (this.cancelled) return;
          if (done) {
            this.eofComplete = true;
            finish();
            controller.close();
          } else {
            this.chunks.push(value.slice());
            controller.enqueue(value);
          }
        } catch (error) {
          if (this.cancelled) return;
          try {
            if (!this.logicalComplete) {
              if (this.signal?.aborted) {
                this.cancelError = errorText(error);
              } else {
                this.readError = errorText(error);
              }
            }
          } finally {
            finish();
          }
          controller.error(error);
        }
      },
      cancel: async reason => {
        this.cancelled = true;
        try {
          if (!this.eofComplete && !this.logicalComplete && reason !== undefined) {
            this.cancelError = errorText(reason);
          }
        } finally {
          try { await reader.cancel(reason); } finally { finish(); }
        }
      },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: this.response.status, statusText: this.response.statusText, headers: this.response.headers });
  }
}
