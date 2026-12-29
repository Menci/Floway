import type { Context, Next } from 'hono';

import {
  createGatewayServices,
  filterResponseHeaders,
  serializeBufferedHttpResponseBody,
  toOwnedBytes,
  type DataPlaneWithUpstreamKind,
  type GatewayAuth,
  type GatewayServices,
  type HostErrorRenderer,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../pipelines/common/index.ts';
import { parseMultipartZeroCopy } from './multipart.ts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  apiKeyFromContext,
  authenticateDataPlaneRequest,
  backgroundSchedulerFromContext,
  clientSettingsFromContext,
  effectiveUpstreamIdsFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  userFromContext,
  type AuthedContext,
  type AuthFailure,
} from '@floway-dev/gateway-runtime';
import { parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import {
  isMultipartFormDataMediaType,
  serializeSseFrame,
  type HttpMultipartPart,
  type HttpRequestBody,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import { UpstreamContractError } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

const formatStreamError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const createTextBodyDecoder = () => {
  const parts: string[] = [];
  const fatal = new TextDecoder('utf-8', { fatal: true });
  let forgiving: TextDecoder | null = null;
  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;
      if (forgiving === null) {
        try {
          const decoded = fatal.decode(chunk, { stream: true });
          if (decoded.length > 0) parts.push(decoded);
          return;
        } catch {
          forgiving = new TextDecoder('utf-8', { ignoreBOM: parts.length > 0 });
        }
      }
      const decoded = forgiving.decode(chunk, { stream: true });
      if (decoded.length > 0) parts.push(decoded);
    },
    finish(): { readonly text: string; readonly validUtf8: boolean } {
      if (forgiving === null) {
        try {
          const tail = fatal.decode();
          if (tail.length > 0) parts.push(tail);
        } catch {
          forgiving = new TextDecoder('utf-8', { ignoreBOM: parts.length > 0 });
          parts.push('\uFFFD');
        }
      } else {
        const tail = forgiving.decode();
        if (tail.length > 0) parts.push(tail);
      }
      const text = parts.join('');
      parts.length = 0;
      return { text, validUtf8: forgiving === null };
    },
  };
};

const parseDecodedTextBody = (text: string, validUtf8: boolean): HttpRequestBody => {
  if (!validUtf8) return { kind: 'text', text };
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

// Reads a full inbound HTTP body into a Uint8Array (used for multipart
// payloads that require contiguous boundary scanning). `streamError` surfaces
// a client mid-upload abort as a non-null message for dump metadata.
const readRequestBody = async (c: Context): Promise<{ bytes: Uint8Array; readonly streamError: string | null }> => {
  if (c.req.raw.body === null) return { bytes: new Uint8Array(), streamError: null };
  try {
    return { bytes: new Uint8Array(await c.req.raw.arrayBuffer()), streamError: null };
  } catch (err) {
    return { bytes: new Uint8Array(), streamError: formatStreamError(err) };
  }
};

// Streams non-multipart inbound bodies in a single pass into incremental UTF-8
// decoding and `DumpAccumulator`'s inbound request handle so large payloads
// spill straight to storage before JSON parsing begins.
const readAndParseInboundHttpBody = async (
  c: Context,
  dump: DumpAccumulator | null,
): Promise<HttpRequestBody> => {
  if (c.req.raw.body === null) return { kind: 'none' };

  const contentType = c.req.raw.headers.get('content-type');
  if (contentType !== null && isMultipartFormDataMediaType(contentType)) {
    const { bytes, streamError } = await readRequestBody(c);
    await dump?.captureRequestBytes(bytes, contentType, streamError);
    return await parseHttpRequestBody(bytes, contentType);
  }

  const requestDump = dump?.beginRequestBody(contentType ?? '') ?? null;
  const reader = c.req.raw.body.getReader();
  const decoder = createTextBodyDecoder();
  let bodyByteLength = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      bodyByteLength += value.byteLength;
      decoder.push(value);
      await requestDump?.write(value);
    }
  } catch (err) {
    await requestDump?.fail(err, formatStreamError(err));
    return { kind: 'none' };
  } finally {
    reader.releaseLock();
  }

  // Finish dump upload before joining the decoded string and parsing JSON so
  // compression/upload buffers and parsed JS graphs never coexist in RAM.
  await requestDump?.finish(bodyByteLength);

  if (bodyByteLength === 0) return { kind: 'none' };
  const { text, validUtf8 } = decoder.finish();
  return parseDecodedTextBody(text, validUtf8);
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
          if (value instanceof File) {
            parts.push({
              name,
              ...(value.type ? { contentType: value.type } : {}),
              value: await fileToUploadedFile(value),
            });
          } else {
            parts.push({ name, value });
          }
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

  return parseDecodedTextBody(text, true);
};

const FLOWAY_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-admin-key',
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

export const renderBufferedInboundHttpResponse = (response: InboundHttpResponse): Response => {
  const { head, body } = response['inbound.http.response'];
  if (body.kind === 'sse') {
    throw new Error('renderHostError must return a buffered InboundHttpResponse');
  }
  const headers = headersToPlainEntries(head.headers);
  const allowedBytes = allowsBody(head.status) ? serializeBufferedHttpResponseBody(body) : null;
  return new Response(allowedBytes, {
    status: head.status,
    headers: new Headers(headers),
  });
};

export const createDataPlaneAuthMiddleware = (
  resolveRenderHostError: (c: AuthedContext) => HostErrorRenderer,
) => async (c: AuthedContext, next: Next): Promise<Response | undefined> => {
  let failure: AuthFailure | null;
  try {
    failure = await authenticateDataPlaneRequest(c);
  } catch (error) {
    return renderBufferedInboundHttpResponse(resolveRenderHostError(c)({ kind: 'panic', error }));
  }
  if (failure !== null) {
    return renderBufferedInboundHttpResponse(resolveRenderHostError(c)({ kind: 'authorization_failed', failure }));
  }
  await next();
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

const submitDumpDiscard = (
  dump: DumpAccumulator,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  const task = (async () => {
    await drainHost();
    await dump.discard();
  })().catch(error => {
    console.error('[dump] staged discard failed:', error);
  });
  waitUntil(task);
};

const launchInboundHttpCall = async (
  host: ReturnType<typeof createHostScope>,
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  c: AuthedContext,
  auth: GatewayAuth,
  startedAt: number,
  runtimeLocation: ReturnType<typeof getRuntimeLocation>,
  bindings: ReturnType<typeof gatewayRuntimeBindingsFromContext>,
  withUpstreamKind: GatewayServices['withUpstreamKind'],
): Promise<{
  readonly call: Promise<InboundHttpResponse>;
  readonly dump: DumpAccumulator | null;
}> => {
  // Inbound body reading, dump staging, and JSON parsing stay inside this inner
  // frame so `servePipelineHttp` retains only `{ call, dump }` across `await call`,
  // keeping raw strings and parsed payloads eligible for GC immediately.
  const dump = auth.apiKey.dumpRetentionSeconds === null
    ? null
    : new DumpAccumulator(
        auth.apiKey,
        {
          method: c.req.method,
          path: c.req.path,
          headers: webHeaderPairs(c.req.raw.headers),
        },
        null,
        startedAt,
        {
          repo: bindings.repo,
          dumpStore: bindings.dumpStore,
          dumpBroker: bindings.dumpBroker,
        },
      );

  const parsedBody = await readAndParseInboundHttpBody(c, dump);

  const services = createGatewayServices({
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    dump,
    ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
  });

  return {
    call: host.run(entry, {
      'inbound.http.url': c.req.url,
      'inbound.http.method': c.req.method,
      'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
      'inbound.http.body': parsedBody,
    }, services),
    dump,
  };
};

export const servePipelineHttp = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
    readonly renderHostError: HostErrorRenderer;
    readonly withUpstreamKind?: DataPlaneWithUpstreamKind;
  },
): Promise<Response> => {
  const startedAt = Date.now();
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const auth: GatewayAuth = {
    user,
    apiKey,
    upstreamIds: effectiveUpstreamIdsFromContext(c),
    clientSettings: clientSettingsFromContext(c),
  };
  const bindings = gatewayRuntimeBindingsFromContext(c);
  const waitUntil = backgroundSchedulerFromContext(c);
  const runtimeLocation = getRuntimeLocation(c.req.raw);

  const withUpstreamKind = options.withUpstreamKind === undefined
    ? undefined
    : <T>(kind: string, fn: () => Promise<T>) => options.withUpstreamKind!(kind, bindings, fn);

  const inboundSignal = c.req.raw.signal;
  const host = createHostScope({
    signal: inboundSignal,
    waitUntil,
  });

  const { call, dump } = await launchInboundHttpCall(
    host,
    options.entry,
    c,
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    withUpstreamKind,
  );

  let res: InboundHttpResponse;
  try {
    res = await call;
  } catch (error) {
    host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (inboundSignal.aborted) {
      if (dump !== null) submitDumpDiscard(dump, () => host.drainBackground(), waitUntil);
      return new Response(null, { status: 499 });
    }

    const panicRes = options.renderHostError({ kind: 'panic', error });
    const { head: panicHead, body: panicBody } = panicRes['inbound.http.response'];
    if (panicBody.kind === 'sse') {
      throw new Error('renderHostError must return a buffered InboundHttpResponse');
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
    if (dump !== null) submitDumpDiscard(dump, () => host.drainBackground(), waitUntil);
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
        encoding: 'utf8',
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
