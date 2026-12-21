import { bytesToStream, chunksToStream } from './stream.ts';
import { REDACTED_HEADER_VALUE, type DumpWriteExchange } from '@floway-dev/gateway-contracts';
import { isSecret, type HttpHeaders } from '@floway-dev/pipeline';
import { createGunzipTransform, createGzipTransform } from '@floway-dev/platform';
import type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseHead,
} from '@floway-dev/upstream';

const errorText = (error: unknown): string =>
  error instanceof Error ? error.stack ?? error.message : String(error);

const redactHeadersAtRest = (headers: HttpHeaders): Array<[string, string]> =>
  headers.map(([name, value]): [string, string] => [name, isSecret(value) ? REDACTED_HEADER_VALUE : value]);

interface HttpCaptureSession {
  readonly capture: HttpCapture;
  readonly finalize: () => Promise<void>;
}

export const createHttpCapture = (exchanges: DumpWriteExchange[]): HttpCaptureSession => {
  const pendingRequestBodies: Array<() => Promise<void>> = [];

  const capture: HttpCapture = (request: HttpCaptureRequest): HttpCaptureRecorder => {
    const isStreamBody = request.body instanceof ReadableStream;
    const initialRequestBytes = request.body === undefined || isStreamBody
      ? new Uint8Array(0)
      : request.body.slice();
    const exchange: DumpWriteExchange = {
      upstreamId: request.upstreamId,
      request: {
        url: request.url,
        method: request.method,
        headers: redactHeadersAtRest(request.headers),
        body: { byteLength: initialRequestBytes.byteLength, open: () => bytesToStream(initialRequestBytes) },
      },
      response: null,
      error: null,
    };
    exchanges.push(exchange);

    if (isStreamBody) {
      // Lock the outbound request stream synchronously so sendHttp runs lockstep tee, gzipping chunks incrementally while the upload is in flight.
      const gzChunks: Uint8Array[] = [];
      let byteLength = 0;
      let captureError: { readonly value: unknown } | null = null;
      const gzReader = request.body
        .pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            byteLength += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }))
        .pipeThrough(createGzipTransform())
        .getReader();
      const pump = (async () => {
        try {
          for (;;) {
            const { value, done } = await gzReader.read();
            if (done) break;
            if (value.byteLength > 0) gzChunks.push(value);
          }
        } catch (error) {
          captureError = { value: error };
          try {
            await gzReader.cancel(error);
          } catch {
            // Preserve the causal stream error.
          }
        } finally {
          gzReader.releaseLock();
        }
      })();

      pendingRequestBodies.push(async () => {
        await pump;
        if (captureError !== null) {
          gzChunks.length = 0;
          exchange.error ??= errorText(captureError.value);
          return;
        }
        exchange.request.body = {
          byteLength,
          open: () => chunksToStream(gzChunks).pipeThrough(createGunzipTransform()),
        };
      });
    }

    let terminated = false;

    const chunks: Uint8Array[] = [];
    const responseBody = {
      byteLength: 0,
      open: () => chunksToStream(chunks),
    };
    const failExchange = (message: string): void => {
      if (exchange.response !== null) exchange.response.error = message;
      else exchange.error = message;
    };

    return {
      recordResponse: (head: HttpResponseHead): void => {
        exchange.response = {
          status: head.status,
          headers: redactHeadersAtRest(head.headers),
          body: responseBody,
          complete: false,
          error: null,
        };
      },
      recordChunk: (chunk: Uint8Array): void => {
        if (terminated || chunk.byteLength === 0) return;
        const copy = chunk.slice();
        chunks.push(copy);
        responseBody.byteLength += copy.byteLength;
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
    const tasks = pendingRequestBodies.splice(0);
    await Promise.all(tasks.map(task => task()));
  };

  return { capture, finalize };
};
