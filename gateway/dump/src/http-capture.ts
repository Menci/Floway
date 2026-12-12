import { encodeBodyForWire } from './wire.ts';
import type { DumpCapture } from '@floway-dev/gateway-contracts';
import { isSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseHead,
} from '@floway-dev/upstream';

const REDACTED_SECRET_VALUE = '[redacted]';

const errorText = (error: unknown): string =>
  error instanceof Error ? error.stack ?? error.message : String(error);

const redactHeadersAtRest = (headers: HttpHeaders): Array<[string, string]> =>
  headers.map(([name, value]): [string, string] => [name, isSecret(value) ? REDACTED_SECRET_VALUE : value]);

const contentTypeOf = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const createHttpCapture = (exchanges: DumpCapture['exchanges']): HttpCapture =>
  (request: HttpCaptureRequest): HttpCaptureRecorder => {
    const requestHeaders = redactHeadersAtRest(request.headers);
    const requestBytes = request.body === undefined ? new Uint8Array(0) : request.body.slice();
    const exchange: DumpCapture['exchanges'][number] = {
      upstreamId: request.upstreamId,
      request: {
        url: request.url,
        method: request.method,
        headers: requestHeaders,
        body: encodeBodyForWire(requestBytes, contentTypeOf(requestHeaders)),
      },
      response: null,
      error: null,
    };
    exchanges.push(exchange);

    let responseHead: { readonly status: number; readonly headers: Array<[string, string]> } | null = null;
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let complete = false;
    let responseError: string | null = null;
    let terminated = false;

    const snapshotResponse = (): NonNullable<DumpCapture['exchanges'][number]['response']> => {
      const head = responseHead!;
      return {
        status: head.status,
        headers: head.headers,
        body: encodeBodyForWire(concatChunks(chunks, totalBytes), contentTypeOf(head.headers)),
        complete,
        error: responseError,
      };
    };

    return {
      recordResponse: (head: HttpResponseHead): void => {
        responseHead = {
          status: head.status,
          headers: redactHeadersAtRest(head.headers),
        };
        Object.defineProperty(exchange, 'response', {
          enumerable: true,
          configurable: true,
          get: () => snapshotResponse(),
        });
      },
      recordChunk: (chunk: Uint8Array): void => {
        if (terminated || chunk.byteLength === 0) return;
        const copy = chunk.slice();
        chunks.push(copy);
        totalBytes += copy.byteLength;
      },
      finish: (): void => {
        if (terminated) return;
        terminated = true;
        complete = true;
      },
      cancel: (reason?: unknown): void => {
        if (terminated) return;
        terminated = true;
        if (reason !== undefined) {
          if (responseHead !== null) {
            responseError = errorText(reason);
          } else {
            exchange.error = errorText(reason);
          }
        }
      },
      fail: (error: unknown): void => {
        if (terminated) return;
        terminated = true;
        const message = errorText(error);
        if (responseHead !== null) {
          responseError = message;
        } else {
          exchange.error = message;
        }
      },
    };
  };
