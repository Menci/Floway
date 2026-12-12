import type { Context } from 'hono';

import { parseMultipartZeroCopy } from './multipart.ts';
import { DumpAccumulator } from '../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  clientSettingsFromContext,
  effectiveUpstreamIdsFromContext,
  userFromContext,
  type AuthedContext,
} from '../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { gatewayRuntimeBindingsFromContext } from '../../runtime/bindings.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import {
  createGatewayServices,
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  filterResponseHeaders,
  serializeBufferedHttpResponseBody,
  sseResponseHeaders,
  toOwnedBytes,
  type EarlyStreamRoutePolicy,
  type GatewayAuth,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../pipelines/common/index.ts';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  setHeader,
  type CompiledPipeline,
  type HttpHeaders,
  type StreamReader,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import {
  isEarlyStreamResponseEnabled,
  isMultipartFormDataMediaType,
  parseJSONWithRawNumbers,
  serializeSseFrame,
  type HttpMultipartPart,
  type HttpRequestBody,
  type ResolvedClientSettings,
  type SseWritableFrame,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import { UpstreamContractError, type AbortedFailure } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

// Grace period before committing an early HTTP 200 SSE response. Fast local
// validation failures and fast upstream responses (including 4xx/5xx with
// headers like Retry-After) settle inside this window and preserve verbatim
// HTTP status and headers; only slow upstream TTFB crosses into early SSE.
export const EARLY_STREAM_GRACE_PERIOD_MS = 5_000;

// Inbound body bytes read once at the HTTP host boundary so both payload
// parsing and dump archival observe the exact same buffer. `streamError`
// surfaces a client mid-upload abort as a non-null message for dump metadata.
const readRequestBody = async (c: Context): Promise<{ bytes: Uint8Array; readonly streamError: string | null }> => {
  if (c.req.raw.body === null) return { bytes: new Uint8Array(), streamError: null };
  try {
    return { bytes: new Uint8Array(await c.req.raw.arrayBuffer()), streamError: null };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
    return { bytes: new Uint8Array(), streamError: msg.length > 500 ? `${msg.slice(0, 497)}…` : msg };
  }
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const parseHttpRequestBody = async (
  bytes: Uint8Array | null,
  contentType?: string | null,
): Promise<HttpRequestBody> => {
  if (bytes === null || bytes.byteLength === 0) return { kind: 'none' };

  if (contentType !== undefined && contentType !== null && isMultipartFormDataMediaType(contentType)) {
    const fast = parseMultipartZeroCopy(bytes, contentType);
    if (fast.kind === 'ok') return { kind: 'multipart', parts: fast.parts };
    if (fast.kind === 'fallback') {
      try {
        const form = await new Response(toOwnedBytes(bytes), {
          headers: { 'content-type': contentType },
        }).formData();
        const parts: HttpMultipartPart[] = [];
        for (const [name, value] of form.entries()) {
          parts.push({
            name,
            value: value instanceof File ? await fileToUploadedFile(value) : value,
          });
        }
        return { kind: 'multipart', parts };
      } catch {
        return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
      }
    }
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
  }

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      return { kind: 'json', value: parseJSONWithRawNumbers(trimmed) };
    } catch {
      // Malformed JSON falls through to text so endpoints emit protocol-native 400 errors.
    }
  }

  return { kind: 'text', text };
};

const FLOWAY_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-session',
] as const;

const FLOWAY_AUTH_HEADER_SET: ReadonlySet<string> = new Set(FLOWAY_AUTH_HEADERS);

export const stripFlowayAuthHeaders = (headers: HttpHeaders): HttpHeaders =>
  filterHeaders(headers, name => !FLOWAY_AUTH_HEADER_SET.has(name.toLowerCase()));

export const webHeaderPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

// HTTP status codes that prohibit a response body (RFC 9110 §6.4.1).
// Enforced once at the HTTP host boundary.
const allowsBody = (status: number): boolean =>
  status !== 204 && status !== 205 && status !== 304 && (status < 100 || status >= 200);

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
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  const tracked = (async () => {
    await drainHost();
    await dump.writeCaptured(snapshot);
  })().catch(error => {
    console.error('[dump] archive write failed:', error);
    throw error;
  });
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

type SettledCallOutcome =
  | { readonly ok: true; readonly value: InboundHttpResponse }
  | { readonly ok: false; readonly error: unknown };

type TimedOutcome =
  | { readonly kind: 'settled'; readonly outcome: SettledCallOutcome }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

const waitForSettledCallOrTimeout = (
  settledCall: Promise<SettledCallOutcome>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<TimedOutcome> => {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise(resolve => {
    let done = false;
    const finish = (result: TimedOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'aborted' });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    void settledCall.then(outcome => finish({ kind: 'settled', outcome }));
  });
};

const launchInboundHttpCall = async (
  host: ReturnType<typeof createHostScope>,
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  c: AuthedContext,
  requestBody: { bytes: Uint8Array; readonly streamError: string | null },
  services: GatewayServices,
  earlyStream: EarlyStreamRoutePolicy | undefined,
  clientSettings: ResolvedClientSettings,
): Promise<{
  readonly call: Promise<InboundHttpResponse>;
  readonly wantsEarlyStream: boolean;
}> => {
  // Inbound body bytes and parsed payloads must be constructed and released
  // inside this inner frame so `servePipelineHttp` retains only the `call`
  // handle and scalar flag across `await`, keeping request buffers eligible for GC.
  const rawBytes: Uint8Array | null = c.req.raw.body === null ? null : requestBody.bytes;
  requestBody.bytes = EMPTY_BYTES;
  const parsedBody = await parseHttpRequestBody(rawBytes, c.req.raw.headers.get('content-type'));
  const wantsEarlyStream = earlyStream !== undefined
    && isEarlyStreamResponseEnabled(clientSettings, earlyStream.protocol)
    && earlyStream.isStreamingRequest(c.req.url, parsedBody);
  return {
    call: host.run(entry, {
      'inbound.http.url': c.req.url,
      'inbound.http.method': c.req.method,
      'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
      'inbound.http.body': parsedBody,
    }, services),
    wantsEarlyStream,
  };
};

const buildEarlyStreamResponse = (options: {
  readonly call: Promise<InboundHttpResponse>;
  readonly settledCall: Promise<SettledCallOutcome>;
  readonly host: ReturnType<typeof createHostScope>;
  readonly inboundSignal: AbortSignal;
  readonly earlyStream: EarlyStreamRoutePolicy;
  readonly keepAliveChunk: Uint8Array;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
  readonly dump: DumpAccumulator | null;
  readonly waitUntil: BackgroundScheduler;
}): Response => {
  const {
    call,
    settledCall,
    host,
    inboundSignal,
    earlyStream,
    keepAliveChunk,
    panicResponse,
    dump,
    waitUntil,
  } = options;
  const wireLines = headersToPlainEntries(setHeader(
    earlyStream.sseHeaders?.() ?? sseResponseHeaders({ headers: [] }),
    'x-accel-buffering',
    'no',
  ));
  const responseHeaders = new Headers(wireLines);

  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamError: string | null = null;
  let tornDown = false;
  let phase: 'prelude' | 'waiting' | 'pumping' = 'prelude';
  let reader: StreamReader<SseWritableFrame, AbortedFailure> | null = null;

  const recordChunk = (chunk: Uint8Array): void => {
    if (dump !== null && chunk.byteLength > 0) {
      capturedChunks.push(chunk.slice());
      totalBytes += chunk.byteLength;
    }
  };

  const teardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    host.cancel(call);
    reader?.discard();
    host.close();
    if (dump !== null) {
      const bytes = concatChunks(capturedChunks, totalBytes);
      capturedChunks.length = 0;
      submitDumpWrite(dump, {
        status: 200,
        headers: wireLines,
        rawCaptured: true,
        streamed: true,
        bytes,
        payloadBytes: totalBytes,
        streamError,
      }, () => host.drainBackground(), waitUntil);
    }
  };

  const emitBufferedErrorAndClose = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    response: InboundHttpResponse['inbound.http.response'],
  ): void => {
    for (const frame of earlyStream.formatBufferedErrorFrames(response, dump)) {
      const chunk = textEncoder.encode(serializeSseFrame(frame));
      if (chunk.byteLength === 0) continue;
      recordChunk(chunk);
      controller.enqueue(chunk);
    }
    teardown();
    controller.close();
  };

  const readable = new ReadableStream<Uint8Array>({
    pull: async controller => {
      try {
        if (phase === 'prelude') {
          phase = 'waiting';
          if (inboundSignal.aborted) {
            teardown();
            controller.close();
            return;
          }
          recordChunk(keepAliveChunk);
          controller.enqueue(keepAliveChunk);
          return;
        }

        if (phase === 'waiting') {
          const waited = await waitForSettledCallOrTimeout(
            settledCall,
            inboundSignal,
            DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
          );
          if (waited.kind === 'aborted') {
            teardown();
            controller.close();
            return;
          }
          if (waited.kind === 'timeout') {
            recordChunk(keepAliveChunk);
            controller.enqueue(keepAliveChunk);
            return;
          }
          const { outcome } = waited;
          if (!outcome.ok) {
            if (inboundSignal.aborted) {
              teardown();
              controller.close();
              return;
            }
            dump?.failed(outcome.error);
            emitBufferedErrorAndClose(controller, panicResponse(outcome.error)['inbound.http.response']);
            return;
          }
          const { head, body } = outcome.value['inbound.http.response'];
          if (body.kind !== 'sse' || !allowsBody(head.status)) {
            emitBufferedErrorAndClose(controller, outcome.value['inbound.http.response']);
            return;
          }
          reader = host.open(body.stream);
          phase = 'pumping';
        }

        while (reader !== null) {
          const step = await reader.next();
          if (step.done) {
            teardown();
            controller.close();
            return;
          }
          const item = step.value;
          if (!item.ok) {
            streamError = 'Stream aborted';
            teardown();
            controller.close();
            return;
          }
          const chunk = textEncoder.encode(serializeSseFrame(item.value));
          if (chunk.byteLength === 0) continue;
          recordChunk(chunk);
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

  return new Response(readable, { status: 200, headers: responseHeaders });
};

export const servePipelineHttp = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
    readonly panicResponse: (error: unknown) => InboundHttpResponse;
    readonly earlyStream?: EarlyStreamRoutePolicy;
  },
): Promise<Response> => {
  const startedAt = Date.now();
  const requestBody = await readRequestBody(c);
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const clientSettings = clientSettingsFromContext(c);
  const auth: GatewayAuth = {
    user,
    apiKey,
    upstreamIds: effectiveUpstreamIdsFromContext(c),
    clientSettings,
  };
  const bindings = gatewayRuntimeBindingsFromContext(c);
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

  const { call, wantsEarlyStream } = await launchInboundHttpCall(
    host,
    options.entry,
    c,
    requestBody,
    services,
    options.earlyStream,
    clientSettings,
  );

  let res: InboundHttpResponse;
  try {
    if (wantsEarlyStream && options.earlyStream !== undefined) {
      const settledCall: Promise<SettledCallOutcome> = call.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      const grace = await waitForSettledCallOrTimeout(
        settledCall,
        inboundSignal,
        EARLY_STREAM_GRACE_PERIOD_MS,
      );
      if (grace.kind === 'aborted') {
        host.cancel(call);
        host.close();
        return new Response(null, { status: 499 });
      }
      if (grace.kind === 'timeout') {
        const keepAliveChunk = textEncoder.encode(
          serializeSseFrame(options.earlyStream.keepAliveFrame(clientSettings)),
        );
        return buildEarlyStreamResponse({
          call,
          settledCall,
          host,
          inboundSignal,
          earlyStream: options.earlyStream,
          keepAliveChunk,
          panicResponse: options.panicResponse,
          dump,
          waitUntil,
        });
      }
      if (!grace.outcome.ok) throw grace.outcome.error;
      res = grace.outcome.value;
    } else {
      res = await call;
    }
  } catch (error) {
    host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (inboundSignal.aborted) {
      return new Response(null, { status: 499 });
    }

    const panicRes = options.panicResponse(error);
    const { head: panicHead, body: panicBody } = panicRes['inbound.http.response'];
    if (panicBody.kind === 'sse') {
      throw new Error('panicResponse must return a buffered InboundHttpResponse');
    }

    const panicHeaders = headersToPlainEntries(panicHead.headers);
    if (error instanceof UpstreamContractError && error.headers !== undefined) {
      panicHeaders.push(
        ...headersToPlainEntries(filterResponseHeaders(error.headers, { stripContentType: true })),
      );
    }
    const allowedBytes = allowsBody(panicHead.status)
      ? serializeBufferedHttpResponseBody(panicBody)
      : null;

    if (dump !== null) {
      dump.failed(error);
      const capturedBytes = allowedBytes ?? new Uint8Array(0);
      submitDumpWrite(dump, {
        status: panicHead.status,
        headers: panicHeaders,
        rawCaptured: true,
        streamed: false,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      }, () => host.drainBackground(), waitUntil);
    }

    return new Response(allowedBytes, {
      status: panicHead.status,
      headers: new Headers(panicHeaders),
    });
  }

  if (inboundSignal.aborted) {
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened SSE stream) in abort-first order.
    host.cancel(call);
    host.close();
    return new Response(null, { status: 499 });
  }

  const { head, body } = res['inbound.http.response'];
  const { status, headers } = head;
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);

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
        streamed: false,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      }, () => host.drainBackground(), waitUntil);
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
        streamed: false,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }, () => host.drainBackground(), waitUntil);
    }
    return new Response(null, { status, headers: responseHeaders });
  }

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
        streamed: true,
        bytes,
        payloadBytes: totalBytes,
        streamError,
      }, () => host.drainBackground(), waitUntil);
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
            streamError = 'Stream aborted';
            teardown();
            controller.close();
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
