import { createMemoryDumpSpillSession } from './body-writer.ts';
import type { DumpBodyWriter, DumpSpillSession } from './store-contract.ts';
import { contentTypeOf } from './wire.ts';
import {
  REDACTED_HEADER_VALUE,
  type DumpBlobBody,
  type DumpWriteExchange,
} from '@floway-dev/gateway-contracts';
import { isSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseHead,
} from '@floway-dev/upstream';

const EMPTY_BYTES = new Uint8Array(0);

const errorText = (error: unknown): string =>
  error instanceof Error ? error.stack ?? error.message : String(error);

const redactHeadersAtRest = (headers: HttpHeaders): Array<[string, string]> =>
  headers.map(([name, value]): [string, string] => [name, isSecret(value) ? REDACTED_HEADER_VALUE : value]);

// Bridges synchronous `HttpCaptureRecorder.recordChunk` callbacks onto an async
// `DumpBodyWriter` while preserving chunk ordering.
const createQueuedBodyWriter = (writer: DumpBodyWriter<DumpBlobBody>) => {
  let queue: Promise<void> = Promise.resolve();
  let writeError: { readonly value: unknown } | null = null;
  return {
    push(chunk: Uint8Array): void {
      if (writeError !== null || chunk.byteLength === 0) return;
      queue = queue.then(() => writer.write(chunk)).catch(error => {
        writeError ??= { value: error };
      });
    },
    async finish(): Promise<DumpBlobBody> {
      await queue;
      if (writeError !== null) {
        await writer.abort(writeError.value).catch(() => {});
        throw writeError.value;
      }
      return await writer.finish();
    },
  };
};

interface HttpCaptureSession {
  readonly capture: HttpCapture;
  readonly finalize: () => Promise<void>;
}

export const createHttpCapture = (
  exchanges: DumpWriteExchange[],
  session: DumpSpillSession = createMemoryDumpSpillSession(),
): HttpCaptureSession => {
  const pendingFinalizers: Array<() => Promise<void>> = [];

  const capture: HttpCapture = (request: HttpCaptureRequest): HttpCaptureRecorder => {
    const redactedRequestHeaders = redactHeadersAtRest(request.headers);
    const requestContentType = contentTypeOf(redactedRequestHeaders);
    const isStreamBody = request.body instanceof ReadableStream;

    const exchange: DumpWriteExchange = {
      upstreamId: request.upstreamId,
      request: {
        url: request.url,
        method: request.method,
        headers: redactedRequestHeaders,
        body: { kind: 'bytes', bytes: EMPTY_BYTES },
      },
      response: null,
      error: null,
    };
    exchanges.push(exchange);

    if (isStreamBody) {
      // `captureBlobStream` calls `stream.getReader()` synchronously before its
      // first `await`, locking the tee branch immediately so `sendHttp` runs
      // lockstep streaming while large bodies spill straight to gzipped blobs.
      const capturedPromise = session.captureBlobStream(request.body, requestContentType);
      void capturedPromise.catch(() => {});
      pendingFinalizers.push(async () => {
        try {
          exchange.request.body = await capturedPromise;
        } catch (error) {
          exchange.error ??= errorText(error);
        }
      });
    } else if (request.body !== undefined && request.body.byteLength > 0) {
      const copy = request.body.slice();
      const capturedPromise = session.captureBlobBytes(copy, requestContentType);
      void capturedPromise.catch(() => {});
      pendingFinalizers.push(async () => {
        try {
          exchange.request.body = await capturedPromise;
        } catch (error) {
          exchange.error ??= errorText(error);
        }
      });
    }

    let terminated = false;
    let responseWriter: ReturnType<typeof createQueuedBodyWriter> | null = null;

    const failExchange = (message: string): void => {
      if (exchange.response !== null) exchange.response.error = message;
      else exchange.error = message;
    };

    pendingFinalizers.push(async () => {
      if (responseWriter === null) return;
      try {
        const body = await responseWriter.finish();
        if (exchange.response !== null) exchange.response.body = body;
      } catch (error) {
        if (exchange.response !== null) exchange.response.error ??= errorText(error);
      }
    });

    return {
      recordResponse: (head: HttpResponseHead): void => {
        const redactedResponseHeaders = redactHeadersAtRest(head.headers);
        responseWriter = createQueuedBodyWriter(
          session.createBlobWriter(contentTypeOf(redactedResponseHeaders)),
        );
        exchange.response = {
          status: head.status,
          headers: redactedResponseHeaders,
          body: { kind: 'bytes', bytes: EMPTY_BYTES },
          complete: false,
          error: null,
        };
      },
      recordChunk: (chunk: Uint8Array): void => {
        if (terminated || chunk.byteLength === 0) return;
        responseWriter?.push(chunk.slice());
      },
      finish: (): void => {
        if (terminated) return;
        terminated = true;
        if (exchange.response !== null) exchange.response.complete = true;
      },
      cancel: (reason?: unknown): void => {
        if (terminated) return;
        terminated = true;
        if (reason !== undefined) failExchange(errorText(reason));
      },
      fail: (error: unknown): void => {
        if (terminated) return;
        terminated = true;
        failExchange(errorText(error));
      },
    };
  };

  const finalize = async (): Promise<void> => {
    const tasks = pendingFinalizers.splice(0);
    await Promise.all(tasks.map(task => task()));
  };

  return { capture, finalize };
};
