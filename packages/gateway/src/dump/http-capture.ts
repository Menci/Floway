import type { DumpCapture } from './types.ts';
import { encodeBodyForWire } from './wire.ts';
import { isReplayableBody, toRequestInit, type Fetcher, type FetchResponse } from '@floway-dev/http';

const errorText = (error: unknown): string => error instanceof Error ? error.stack ?? error.message : String(error);

const isNullBodyStatus = (status: number): boolean => status === 204 || status === 205 || status === 304;

export class HttpCapture {
  readonly exchanges: DumpCapture['exchanges'] = [];

  wrapFetcher(fetcher: Fetcher, upstreamId: string): Fetcher {
    return async (url, init) => {
      const rawBody = init.body;
      let bytes: Uint8Array<ArrayBuffer>;
      let requestMethod: string;
      let requestHeaders: Headers;

      if (rawBody === null || rawBody === undefined) {
        const probe = new Request(url, {
          ...(init.method !== undefined ? { method: init.method } : {}),
          ...(init.headers !== undefined ? { headers: init.headers } : {}),
        });
        bytes = new Uint8Array();
        requestMethod = probe.method;
        requestHeaders = probe.headers;
      } else if (rawBody instanceof Uint8Array) {
        const probe = new Request(url, {
          ...(init.method !== undefined ? { method: init.method } : {}),
          ...(init.headers !== undefined ? { headers: init.headers } : {}),
        });
        bytes = new Uint8Array(rawBody);
        requestMethod = probe.method;
        requestHeaders = probe.headers;
      } else {
        const opened = isReplayableBody(rawBody) ? rawBody.open() : rawBody;
        // Omit init.signal from the local capture Request so buffering the body
        // does not fail with an abort before the underlying fetcher runs.
        const { signal: _signal, ...initWithoutSignal } = init;
        const requestInit: RequestInit & { duplex: 'half' } = {
          ...toRequestInit(initWithoutSignal, opened),
          duplex: 'half',
        };
        const request = new Request(url, requestInit);
        requestMethod = request.method;
        requestHeaders = request.headers;
        bytes = new Uint8Array(await request.arrayBuffer());
      }

      // The Request validates the lines and supplies a missing Content-Type, but
      // its Headers list combines fields that a socket can send separately.
      const headers: Array<[string, string]> = Array.isArray(init.headers)
        ? init.headers.map(([name, value]) => [name, value])
        : [...requestHeaders];
      const contentType = requestHeaders.get('content-type');
      if (contentType !== null && !headers.some(([name]) => name.toLowerCase() === 'content-type')) {
        headers.push(['content-type', contentType]);
      }

      const exchange: DumpCapture['exchanges'][number] = {
        upstreamId,
        request: {
          url,
          method: requestMethod,
          headers,
          body: encodeBodyForWire(bytes, contentType ?? ''),
        },
        response: null,
        error: null,
      };
      this.exchanges.push(exchange);
      try {
        const response = await fetcher(url, {
          ...init,
          headers,
          body: rawBody == null ? null : bytes,
        });
        const capture = new RawResponseCapture(response);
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
  private complete = false;
  private cancelled = false;
  private error: string | null = null;

  constructor(private readonly response: FetchResponse) {}

  snapshot(): NonNullable<DumpCapture['exchanges'][number]['response']> {
    const bytes = new Uint8Array(this.chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of this.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      status: this.response.status,
      headers: Array.from(this.response.headerLines ?? this.response.headers, ([name, value]) => [name, value]),
      body: encodeBodyForWire(bytes, this.response.headers.get('content-type') ?? ''),
      complete: this.complete,
      error: this.error,
    };
  }

  wrap(): FetchResponse {
    if (this.response.body === null || isNullBodyStatus(this.response.status)) {
      this.complete = true;
      if (this.response.body !== null) {
        void this.response.body.cancel().catch(() => undefined);
      }
      return this.response;
    }
    const reader = this.response.body.getReader();
    let released = false;
    const finish = (): void => {
      if (!released) {
        released = true;
        reader.releaseLock();
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async controller => {
        try {
          const { value, done } = await reader.read();
          if (this.cancelled) return;
          if (done) {
            this.complete = true;
            finish();
            controller.close();
          } else {
            if (value.byteLength > 0) this.chunks.push(value.slice());
            controller.enqueue(value);
          }
        } catch (error) {
          if (this.cancelled) return;
          this.error = errorText(error);
          finish();
          controller.error(error);
        }
      },
      cancel: async reason => {
        this.cancelled = true;
        if (reason !== undefined && this.error === null) this.error = errorText(reason);
        try {
          await reader.cancel(reason);
        } finally {
          finish();
        }
      },
    }, { highWaterMark: 0 });
    const { status, statusText, headers, headerLines, classifyBodyFailure } = this.response;
    return Object.assign(new Response(stream, { status, statusText, headers }), {
      ...(headerLines !== undefined && { headerLines }),
      ...(classifyBodyFailure !== undefined && { classifyBodyFailure: classifyBodyFailure.bind(this.response) }),
    });
  }
}
