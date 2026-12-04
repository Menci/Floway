import type { HttpResponseStreamError } from './facts.ts';
import {
  createGatewayServices,
  resolveDefaultPipelineBindings,
  type CreateGatewayServicesOptions,
  type GatewayAuth,
  type GatewayServices,
  type PipelineRuntimeBindings,
} from './services.ts';
import { DumpAccumulator } from '../../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  effectiveUpstreamIdsFromContext,
  userFromContext,
  type AuthedContext,
} from '../../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../../runtime/background.ts';
import { getRuntimeLocation } from '../../../runtime/runtime-info.ts';
import { readRequestBody } from '../../shared/request-body.ts';
import {
  createHostScope,
  createLogger,
  defaultLogSink,
  filterHeaders,
  headersToPlainEntries,
  isManagedStream,
  withStageLogger,
  type Entry,
  type HttpHeaders,
  type LogSink,
  type ManagedStream,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import {
  headersFromWebHeaders,
  toInternalDebugError,
} from '@floway-dev/upstream';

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

export interface HttpPipelineEntryInput {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | null;
}

export interface HttpPipelineEntryOutput {
  'http.status': number;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | ManagedStream<Uint8Array, HttpResponseStreamError> | null;
}

export interface ServePipelineHttpOptions<
  I extends HttpPipelineEntryInput = HttpPipelineEntryInput,
  O extends HttpPipelineEntryOutput = HttpPipelineEntryOutput,
> {
  readonly entry: Entry<I, O, GatewayServices>;
  readonly resolveBindings?: (c: AuthedContext) => PipelineRuntimeBindings;
  readonly panicResponse?: (error: unknown) => Response;
  readonly extraFacts?: (c: AuthedContext) => Omit<I, keyof HttpPipelineEntryInput>;
  readonly log?: LogSink;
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

const toOwnedBodyInit = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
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
  I extends HttpPipelineEntryInput = HttpPipelineEntryInput,
  O extends HttpPipelineEntryOutput = HttpPipelineEntryOutput,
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

  const rootLog = createLogger(options.log ?? defaultLogSink);

  const services = createGatewayServices({
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    dump,
    log: rootLog,
    ...options.serviceOverrides?.(c),
  });

  const inboundSignal = options.signal?.(c) ?? c.req.raw.signal;
  const hostAbortController = new AbortController();
  const onInboundAbort = (): void => {
    hostAbortController.abort(inboundSignal.reason);
  };
  if (inboundSignal.aborted) {
    hostAbortController.abort(inboundSignal.reason);
  } else {
    inboundSignal.addEventListener('abort', onInboundAbort, { once: true });
  }

  const host = createHostScope({
    signal: hostAbortController.signal,
    waitUntil,
    log: rootLog,
  });

  const initialBody: Uint8Array | null = c.req.raw.body === null ? null : requestBody.bytes;
  // Release local reference after handing bytes into facts and dump preparation.
  requestBody.bytes = new Uint8Array(0);

  const baseFacts: HttpPipelineEntryInput = {
    'http.url': c.req.url,
    'http.method': c.req.method,
    'http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
    'http.body': initialBody,
  };
  const extraFacts = options.extraFacts?.(c);
  const initialFacts = (extraFacts === undefined ? baseFacts : { ...baseFacts, ...extraFacts }) as I;

  const call = host.run(options.entry, initialFacts, { services, scopeServices: withStageLogger });

  let answer: O;
  try {
    answer = await call;
  } catch (error) {
    inboundSignal.removeEventListener('abort', onInboundAbort);
    host.abort(call).discard();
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
      }, waitUntil, options.log);
    }
    return response;
  }

  const status = answer['http.status'];
  const wireLines = headersToPlainEntries(answer['http.headers']);
  const responseHeaders = new Headers(wireLines);
  const body = answer['http.body'];

  if (!isManagedStream(body)) {
    inboundSignal.removeEventListener('abort', onInboundAbort);
    host.abort(call).discard();
    host.close();

    const allowedBody = allowsBody(status) ? body : null;
    if (dump !== null) {
      const capturedBytes = allowedBody ?? new Uint8Array(0);
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      }, waitUntil, options.log);
    }
    return new Response(
      allowedBody === null ? null : toOwnedBodyInit(allowedBody),
      { status, headers: responseHeaders },
    );
  }

  if (!allowsBody(status)) {
    inboundSignal.removeEventListener('abort', onInboundAbort);
    host.discard(body);
    host.abort(call).discard();
    host.close();
    if (dump !== null) {
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }, waitUntil, options.log);
    }
    return new Response(null, { status, headers: responseHeaders });
  }

  dump?.setWantsStream(true);
  const cursor = host.read(body);
  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamError: string | null = null;
  let tornDown = false;

  const teardown = (abortReason?: unknown): void => {
    if (tornDown) return;
    tornDown = true;
    inboundSignal.removeEventListener('abort', onInboundAbort);
    cursor.discard();
    if (abortReason !== undefined) {
      hostAbortController.abort(abortReason);
    }
    host.abort(call, abortReason).discard();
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
      }, waitUntil, options.log);
    }
  };

  // Tap response chunks inside a single ReadableStream (no `response.body.tee()`).
  const readable = new ReadableStream<Uint8Array>({
    pull: async controller => {
      try {
        while (true) {
          const step = await cursor.next();
          if (step.done) {
            teardown();
            controller.close();
            return;
          }
          const item = step.value;
          if (!item.ok) {
            if (item.error.kind === 'aborted') {
              streamError = 'Stream aborted';
              teardown(item.error.reason);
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
          const chunk = item.value;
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
        if (!hostAbortController.signal.aborted) {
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
      teardown(reason ?? new DOMException('Client cancelled response stream', 'AbortError'));
    },
  }, { highWaterMark: 0 });

  return new Response(readable, { status, headers: responseHeaders });
};
