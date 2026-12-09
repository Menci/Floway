import { filterResponseHeaders } from './errors.ts';
import { parseHttpRequestBody, serializeBufferedHttpResponseBody } from './http-body.ts';
import { DumpAccumulator } from '../../../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  effectiveUpstreamIdsFromContext,
  userFromContext,
  type AuthedContext,
} from '../../../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../../../runtime/background.ts';
import type { GatewayRuntimeBindings } from '../../../../runtime/bindings.ts';
import { getRuntimeLocation } from '../../../../runtime/runtime-info.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { readRequestBody } from '../../../shared/request-body.ts';
import {
  createGatewayServices,
  resolveDefaultRuntimeBindings,
  type GatewayAuth,
  type GatewayServices,
} from '../services.ts';
import type { InboundHttpRequest, InboundHttpResponse } from '../space.ts';
import { isAbortError } from '@floway-dev/http';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { serializeSseFrame } from '@floway-dev/protocols/common';
import { UpstreamContractError } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();

const FLOWAY_AUTH_HEADERS = [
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
const allowsBody = (status: number): boolean =>
  status !== 204 && status !== 205 && status !== 304 && (status < 100 || status >= 200);

export interface ServePipelineHttpOptions {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly resolveBindings?: (c: AuthedContext) => GatewayRuntimeBindings;
  readonly panicResponse?: (error: unknown) => Response;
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
): void => {
  const tracked = dump.writeCaptured(snapshot).catch(error => {
    console.error('[dump] archive write failed:', error);
    throw error;
  });
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

export const servePipelineHttp = async (
  c: AuthedContext,
  options: ServePipelineHttpOptions,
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
  const bindings = options.resolveBindings?.(c) ?? resolveDefaultRuntimeBindings();
  const waitUntil = backgroundSchedulerFromContext(c);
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
  });

  const inboundSignal = c.req.raw.signal;
  const host = createHostScope({
    signal: inboundSignal,
    waitUntil,
  });

  const rawBytes: Uint8Array | null = c.req.raw.body === null ? null : requestBody.bytes;
  // Release local reference after handing bytes into dump preparation and body parsing.
  requestBody.bytes = new Uint8Array(0);
  const parsedBody = await parseHttpRequestBody(rawBytes, c.req.raw.headers.get('content-type'));

  const initialRequest: InboundHttpRequest = {
    'inbound.http.url': c.req.url,
    'inbound.http.method': c.req.method,
    'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
    'inbound.http.body': parsedBody,
  };

  const call = host.run(options.entry, initialRequest, services);

  let res: InboundHttpResponse;
  try {
    res = await call;
  } catch (error) {
    host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a 502 panic response or archiving a panic dump.
    if (inboundSignal.aborted || isAbortError(error)) {
      return new Response(null, { status: 499 });
    }

    const response = (options.panicResponse ?? defaultPanicResponse)(error);
    if (error instanceof UpstreamContractError && error.headers !== undefined) {
      const safeHeaders = headersToPlainEntries(filterResponseHeaders(error.headers, { stripContentType: true }));
      for (const [name, value] of safeHeaders) {
        response.headers.append(name, value);
      }
    }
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
      }, waitUntil);
    }
    return response;
  }

  if (inboundSignal.aborted) {
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened SSE stream) in abort-first order.
    host.cancel(call);
    host.close();
    return new Response(null, { status: 499 });
  }

  const { status, headers } = res['inbound.http.head'];
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);
  const body = res['inbound.http.body'];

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
      }, waitUntil);
    }
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
    // Cancelling the call aborts its child signal before discarding `body.stream`.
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
      }, waitUntil);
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
    // Cancel the call before discarding the reader so every upstream producer
    // observes `signal.aborted === true` before drain-to-EOF runs.
    host.cancel(call);
    reader.discard();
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
      }, waitUntil);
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
            streamError = item.error.error.message;
            dump?.failed(item.error.error);
            teardown();
            controller.error(item.error.error);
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
