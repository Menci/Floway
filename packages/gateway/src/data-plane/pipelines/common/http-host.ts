import { parseHttpRequestBody, serializeBufferedHttpResponseBody } from './http-body.ts';
import {
  createGatewayServices,
  resolveDefaultPipelineBindings,
  type CreateGatewayServicesOptions,
  type GatewayAuth,
  type GatewayServices,
  type PipelineRuntimeBindings,
} from './services.ts';
import type { DownstreamHttpResponseBody } from './space.ts';
import { DumpAccumulator } from '../../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  effectiveUpstreamIdsFromContext,
  userFromContext,
  type AuthedContext,
} from '../../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../../runtime/background.ts';
import { getRuntimeLocation } from '../../../runtime/runtime-info.ts';
import { toInternalDebugError } from '../../shared/internal-error.ts';
import { readRequestBody } from '../../shared/request-body.ts';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
  type LogSink,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { serializeSseFrame, type HttpRequestBody } from '@floway-dev/protocols/common';
import type { HttpResponseHead } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

export const FLOWAY_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-session',
] as const;

const FLOWAY_AUTH_HEADER_SET: ReadonlySet<string> = new Set(FLOWAY_AUTH_HEADERS);

export const stripFlowayAuthHeaders = (headers: HttpHeaders): HttpHeaders =>
  filterHeaders(headers, name => !FLOWAY_AUTH_HEADER_SET.has(name.toLowerCase()));

// HTTP status codes that prohibit a response body (RFC 9110 §6.4.1).
// Enforced once at the HTTP host boundary.
export const allowsBody = (status: number): boolean =>
  status !== 204 && status !== 205 && status !== 304 && (status < 100 || status >= 200);

export interface HttpPipelineRequest {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': HttpRequestBody;
}

export interface HttpPipelineResponse {
  'http.head': HttpResponseHead;
  'http.body': DownstreamHttpResponseBody;
}

export interface ServePipelineHttpOptions<
  I extends HttpPipelineRequest = HttpPipelineRequest,
  O extends HttpPipelineResponse = HttpPipelineResponse,
> {
  readonly entry: CompiledPipeline<I, O, GatewayServices>;
  readonly resolveBindings?: (c: AuthedContext) => PipelineRuntimeBindings;
  readonly panicResponse?: (error: unknown) => Response;
  readonly extraRequest?: (c: AuthedContext) => Omit<I, keyof HttpPipelineRequest>;
  readonly onLog?: LogSink;
  readonly signal?: (c: AuthedContext) => AbortSignal;
  readonly waitUntil?: (c: AuthedContext) => BackgroundScheduler;
  readonly serviceOverrides?: (c: AuthedContext) => Partial<CreateGatewayServicesOptions>;
}

const defaultPanicResponse = (error: unknown): Response =>
  Response.json({ error: toInternalDebugError(error) }, { status: 502 });

const webHeaderPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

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

const submitDumpWrite = (
  dump: DumpAccumulator,
  snapshot: Parameters<DumpAccumulator['writeCaptured']>[0],
  waitUntil: BackgroundScheduler,
  logSink?: LogSink,
): void => {
  const tracked = dump.writeCaptured(snapshot).catch(error => {
    if (logSink !== undefined) {
      logSink({
        level: 'error',
        stage: 'gateway:http-host',
        message: 'Dump archive write failed',
        error,
      });
    } else {
      console.error('[dump] archive write failed:', error);
    }
    throw error;
  });
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

export const servePipelineHttp = async <
  I extends HttpPipelineRequest = HttpPipelineRequest,
  O extends HttpPipelineResponse = HttpPipelineResponse,
>(
  c: AuthedContext,
  options: ServePipelineHttpOptions<I, O>,
): Promise<Response> => {
  const startedAt = Date.now();
  const requestBody = await readRequestBody(c);
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const auth: GatewayAuth = {
    user,
    apiKey,
    upstreamIds: effectiveUpstreamIdsFromContext(c),
    randomizeUpstreams: apiKey.randomizeUpstreams,
  };
  const bindings = options.resolveBindings?.(c) ?? resolveDefaultPipelineBindings();
  const waitUntil = options.waitUntil?.(c) ?? backgroundSchedulerFromContext(c);
  const runtimeLocation = getRuntimeLocation(c.req.raw);

  const dump = apiKey.dumpRetentionSeconds === null
    ? null
    : new DumpAccumulator(
        apiKey,
        {
          method: c.req.method,
          path: c.req.path,
          headers: webHeaderPairs(c.req.raw.headers),
          bodyByteLength: requestBody.bytes.byteLength,
          streamError: requestBody.streamError,
        },
        requestBody.bytes,
        startedAt,
        waitUntil,
        false,
        undefined,
        {
          repo: bindings.repo,
          dumpStore: bindings.dumpStore,
          dumpBroker: bindings.dumpBroker,
        },
      );

  const services = createGatewayServices({
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    dump,
    ...options.serviceOverrides?.(c),
  });

  const inboundSignal = options.signal?.(c) ?? c.req.raw.signal;
  const host = createHostScope({
    signal: inboundSignal,
    waitUntil,
    ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
  });

  const rawBytes: Uint8Array | null = c.req.raw.body === null ? null : requestBody.bytes;
  // Release local reference after handing bytes into dump preparation and body parsing.
  requestBody.bytes = new Uint8Array(0);
  const parsedBody = await parseHttpRequestBody(rawBytes, c.req.raw.headers.get('content-type'));

  const baseRequest: HttpPipelineRequest = {
    'http.url': c.req.url,
    'http.method': c.req.method,
    'http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
    'http.body': parsedBody,
  };
  const extraRequest = options.extraRequest?.(c);
  const initialRequest = (extraRequest === undefined ? baseRequest : { ...baseRequest, ...extraRequest }) as I;

  const call = host.run(options.entry, initialRequest, services);

  let res: O;
  try {
    res = await call;
  } catch (error) {
    host.cancel(call);
    host.close();

    const response = (options.panicResponse ?? defaultPanicResponse)(error);
    if (dump !== null) {
      dump.failed(error);
      const responseBytes = response.body === null
        ? new Uint8Array(0)
        : new Uint8Array(await response.clone().arrayBuffer());
      submitDumpWrite(dump, {
        status: response.status,
        headers: webHeaderPairs(response.headers),
        rawCaptured: true,
        bytes: responseBytes,
        payloadBytes: responseBytes.byteLength,
        streamError: null,
      }, waitUntil, options.onLog);
    }
    return response;
  }

  const { status, headers } = res['http.head'];
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);
  const body = res['http.body'];

  if (body.kind !== 'sse') {
    host.cancel(call);
    host.close();

    const allowedBytes = allowsBody(status) ? serializeBufferedHttpResponseBody(body) : null;
    if (dump !== null) {
      const capturedBytes = allowedBytes ?? new Uint8Array(0);
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      }, waitUntil, options.onLog);
    }
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
    host.discard(body.stream);
    host.cancel(call);
    host.close();
    if (dump !== null) {
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }, waitUntil, options.onLog);
    }
    return new Response(null, { status, headers: responseHeaders });
  }

  dump?.setWantsStream(true);
  const reader = host.open(body.stream);
  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamError: string | null = null;
  let tornDown = false;

  const teardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    reader.discard();
    host.cancel(call);
    host.close();
    if (dump !== null) {
      const bytes = concatChunks(capturedChunks, totalBytes);
      capturedChunks.length = 0;
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        bytes,
        payloadBytes: totalBytes,
        streamError,
      }, waitUntil, options.onLog);
    }
  };

  // Tap response chunks inside a single ReadableStream (no `response.body.tee()`).
  const readable = new ReadableStream<Uint8Array>({
    pull: async controller => {
      try {
        while (true) {
          const step = await reader.next();
          if (step.done) {
            teardown();
            controller.close();
            return;
          }
          const item = step.value;
          if (!item.ok) {
            if (item.error.kind === 'aborted') {
              streamError = 'Stream aborted';
              teardown();
              controller.close();
              return;
            }
            streamError = item.error.message;
            const errCause = item.error.cause ?? new Error(item.error.message);
            dump?.failed(errCause);
            teardown();
            controller.error(errCause);
            return;
          }
          const chunk = textEncoder.encode(serializeSseFrame(item.value));
          if (chunk.byteLength === 0) continue;
          if (dump !== null) {
            capturedChunks.push(chunk.slice());
            totalBytes += chunk.byteLength;
          }
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
        streamError = error instanceof Error ? error.message : String(error);
        if (!tornDown && !inboundSignal.aborted) {
          dump?.failed(error);
        }
        teardown();
        controller.error(error);
      }
    },
    cancel: reason => {
      streamError ??= reason instanceof Error
        ? reason.message
        : reason !== undefined
          ? String(reason)
          : 'Client cancelled response stream';
      teardown();
    },
  }, { highWaterMark: 0 });

  return new Response(readable, { status, headers: responseHeaders });
};
